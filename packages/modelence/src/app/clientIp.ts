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
function resolveTrustedProxies(): string | string[] | undefined {
  const { trustedProxies } = getSecurityConfig();
  const envTrustedProxies = parseTrustedProxies(process.env.MODELENCE_TRUSTED_PROXIES);
  if (!envTrustedProxies) {
    return trustedProxies;
  }
  const configTrustedProxies =
    typeof trustedProxies === 'string'
      ? (parseTrustedProxies(trustedProxies) ?? [])
      : (trustedProxies ?? []);
  return [...new Set([...envTrustedProxies, ...configTrustedProxies])];
}

function getTrustedProxySetting(trustProxy = resolveTrustedProxies()) {
  // Preserve the existing behavior for apps without proxy settings.
  return trustProxy === undefined ? true : trustProxy;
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
      'MODELENCE_TRUSTED_PROXIES. Every peer is trusted by default, so direct callers can forge this header ' +
      'and forwarding headers to spoof their IP and bypass per-IP rate limits. Configure security.trustedProxies ' +
      'or MODELENCE_TRUSTED_PROXIES with your trusted proxy IP addresses or CIDR ranges ' +
      '(only use security.trustedProxies: [] when no proxy or load balancer sits in front of the app; behind a ' +
      "proxy, it resolves all clients to the proxy's connection IP so they share one rate-limit bucket)."
  );
}

function parseTrustedProxies(value: string | undefined): string[] | undefined {
  const entries = value
    ?.split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  return entries?.length ? entries : undefined;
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
  const setting = getTrustedProxySetting();
  const ranges =
    typeof setting === 'string' ? setting.split(',').map((value) => value.trim()) : setting;
  const trust = ranges === true ? () => true : proxyaddr.compile(ranges || []);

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
