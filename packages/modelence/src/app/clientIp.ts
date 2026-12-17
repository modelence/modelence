import type { Application, Request } from 'express';
import type { IncomingMessage } from 'http';
import proxyaddr from 'proxy-addr';
import { getSecurityConfig } from './securityConfig';

type ClientIpRequest = Pick<IncomingMessage, 'headers' | 'socket'>;

export function configureTrustedProxies(app: Application) {
  const trustProxy = resolveTrustedProxies();
  warnUntrustedProxyConfig(trustProxy !== undefined);
  app.set('trust proxy', getTrustedProxySetting(trustProxy));
}

/*
  MODELENCE_TRUSTED_PROXIES names the hosting platform's own proxies, and
  security.trustedProxies the app's, such as a customer's proxy in front of
  the platform. Both are trusted, so a hosted app can still list its own.
*/
function resolveTrustedProxies(): string[] | undefined {
  const { trustedProxies } = getSecurityConfig();
  const envTrustedProxies = splitTrustedProxies(process.env.MODELENCE_TRUSTED_PROXIES ?? '');
  const configTrustedProxies =
    typeof trustedProxies === 'string' ? splitTrustedProxies(trustedProxies) : trustedProxies;

  if (envTrustedProxies.length === 0) {
    // A blank variable counts as unset, but an explicit [] in the config still trusts no proxy.
    return configTrustedProxies;
  }
  return [...new Set([...envTrustedProxies, ...(configTrustedProxies ?? [])])];
}

const DEFAULT_TRUSTED_PROXIES = ['loopback', 'linklocal', 'uniquelocal'];

function getTrustedProxySetting(trustProxy = resolveTrustedProxies()) {
  // Without explicit proxy settings, only trust proxies on loopback or a
  // private/link-local network. A direct public caller is then untrusted, so
  // it cannot spoof forwarding headers to choose its rate-limit identity,
  // while the common same-host / private-network reverse-proxy setups keep
  // working. Apps behind a proxy with a public IP must configure
  // security.trustedProxies (or MODELENCE_TRUSTED_PROXIES).
  return trustProxy === undefined ? [...DEFAULT_TRUSTED_PROXIES] : trustProxy;
}

function warnUntrustedProxyConfig(hasTrustedProxies: boolean) {
  if (hasTrustedProxies) {
    return;
  }

  const { clientIpHeader } = getSecurityConfig();
  const configuredHeader = clientIpHeader?.trim();
  if (!configuredHeader) {
    return;
  }

  console.warn(
    `[modelence] security.clientIpHeader (${configuredHeader}) is set without security.trustedProxies or ` +
      'MODELENCE_TRUSTED_PROXIES. Only loopback, link-local and unique-local peers are trusted by default, ' +
      'so a caller that can reach the app from one of those networks can forge this header and forwarding ' +
      'headers to spoof their IP and bypass per-IP rate limits. Configure security.trustedProxies ' +
      'or MODELENCE_TRUSTED_PROXIES with your trusted proxy IP addresses or CIDR ranges ' +
      '(only use security.trustedProxies: [] when no proxy or load balancer sits in front of the app; behind a ' +
      "proxy, it resolves all clients to the proxy's connection IP so they share one rate-limit bucket)."
  );
}

function splitTrustedProxies(value: string): string[] {
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function getTrustedHeaderIp(
  req: ClientIpRequest,
  isTrustedPeer: (address: string) => boolean
): string | undefined {
  const { clientIpHeader } = getSecurityConfig();
  const peerIp = req.socket?.remoteAddress;
  // A direct caller can set this header, so only accept it from a trusted peer.
  if (!clientIpHeader || !peerIp || !isTrustedPeer(peerIp)) {
    return undefined;
  }

  const value = req.headers[clientIpHeader.toLowerCase()];
  return (Array.isArray(value) ? value[0] : value)?.trim() || undefined;
}

function isTrustedByApp(req: Request, peerIp: string): boolean {
  const trust = req.app?.get?.('trust proxy fn');
  return typeof trust === 'function'
    ? Boolean(trust(peerIp, 0))
    : req.app?.get?.('trust proxy') !== false;
}

/**
 * Whether the direct peer is a proxy allowed to set `X-Forwarded-*` headers,
 * by the same `trust proxy` setting Express applies to `req.protocol`.
 */
export function isTrustedProxyPeer(req: Request): boolean {
  const peerIp = req.socket?.remoteAddress;
  return peerIp ? isTrustedByApp(req, peerIp) : false;
}

export function getClientIp(req: Request): string | undefined {
  const headerIp = getTrustedHeaderIp(req, (peerIp) => isTrustedByApp(req, peerIp));
  const ip = headerIp || req.ip || req.socket?.remoteAddress;
  return ip ? normalizeIp(ip) : undefined;
}

export function createClientIpResolver() {
  const trust = proxyaddr.compile(getTrustedProxySetting());

  return (req: IncomingMessage): string | undefined => {
    if (!req.socket?.remoteAddress) {
      return undefined;
    }
    const headerIp = getTrustedHeaderIp(req, (peerIp) => trust(peerIp, 0));
    return normalizeIp(headerIp ?? proxyaddr(req, trust));
  };
}

function normalizeIp(ip: string): string {
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}
