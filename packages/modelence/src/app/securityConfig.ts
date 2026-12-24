import bytes from 'bytes';
import {
  HstsConfig,
  ReferrerPolicy,
  normalizeHsts,
  normalizeNoSniff,
  normalizeReferrerPolicy,
  normalizeScriptSrc,
} from './securityHeaders';

/**
 * Security configuration for the application
 *
 * By default, every response carries:
 * - `Content-Security-Policy: frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`,
 *   preventing the app from being embedded in iframes on other domains
 * - `X-Content-Type-Options: nosniff`
 * - `Referrer-Policy: strict-origin-when-cross-origin`
 *
 * `script-src` and `Strict-Transport-Security` are opt-in.
 *
 * @example
 * ```typescript
 * import { startApp } from 'modelence/server';
 *
 * // Allow embedding in iframes on specific domains
 * startApp({
 *   security: {
 *     frameAncestors: ['https://modelence.com', 'https://app.example.com'],
 *     trustedProxies: ['loopback', 'linklocal', 'uniquelocal'],
 *     clientIpHeader: 'cf-connecting-ip',
 *   },
 * });
 * ```
 *
 * @example
 * ```typescript
 * // Only run scripts served by the app itself or by Stripe, and require HTTPS
 * startApp({
 *   security: {
 *     scriptSrc: ['https://js.stripe.com'],
 *     hsts: { maxAge: 31536000, includeSubDomains: true },
 *     referrerPolicy: 'same-origin',
 *   },
 * });
 * ```
 *
 * @example
 * ```typescript
 * // Allow a browser client on another origin to call this app's API (e.g. Expo
 * // Web, which Metro serves on :8081 while the API runs on :3000). Applies to
 * // module routes and framework API routes, not to SSR pages or static assets.
 * startApp({
 *   security: {
 *     allowedOrigins: ['http://localhost:8081'],
 *   },
 * });
 * ```
 *
 * @example
 * ```typescript
 * // No query or mutation takes large arguments: read at most 256 KB per call
 * startApp({
 *   security: {
 *     methodBodyLimit: '256kb',
 *   },
 * });
 * ```
 */
export type SecurityConfig = {
  /**
   * Additional origins allowed to embed this app in an iframe.
   * The app's own origin (`'self'`) is always included automatically.
   *
   * When not set, only same-origin framing is allowed.
   * When set, `X-Frame-Options` is omitted since it cannot express multiple origins.
   */
  frameAncestors?: string[];

  /**
   * Sources allowed to load scripts, sent as the CSP `script-src` directive.
   * The app's own origin (`'self'`) is always included automatically, so an
   * empty list yields `script-src 'self'` — the strictest policy that still
   * runs the app's bundle.
   *
   * When not set, no `script-src` directive is sent and scripts are unrestricted.
   * Setting it is the main defence against injected scripts reading the session
   * token, which the client keeps in `localStorage`.
   *
   * Each entry is a single CSP source: a host (`https://js.stripe.com`), a
   * scheme (`https:`), or a single-quoted keyword or hash (`'unsafe-eval'`,
   * `'sha256-...'`). Unquoted or unrecognised keywords, `*`, `'none'`,
   * `'strict-dynamic'`, static nonces, and entries holding more than one
   * source throw at startup.
   *
   * Inline scripts in `index.html` (analytics snippets, theme bootstrapping) are
   * blocked unless allowed by hash. Outside production (`NODE_ENV !== 'production'`),
   * `'unsafe-inline'` is added (and hashes dropped, since they would disable it)
   * so the Vite dev server's inline React Refresh preamble can run; test the
   * policy against a production build.
   */
  scriptSrc?: string[];

  /**
   * Sends `Strict-Transport-Security`, telling browsers to reach this host
   * over HTTPS only. `true` uses `max-age=31536000` (one year) without
   * subdomains; pass an object to tune it.
   *
   * Off by default: browsers cache the policy for `maxAge`, so enabling it on
   * a host that still needs plain HTTP (or `includeSubDomains` on a domain with
   * HTTP-only subdomains) is hard to undo. Browsers ignore the header on
   * plain-HTTP responses, so it is safe to leave on in local development.
   */
  hsts?: boolean | HstsConfig;

  /**
   * Value of the `Referrer-Policy` header. Defaults to
   * `'strict-origin-when-cross-origin'`, which sends only the origin to other
   * sites and nothing on HTTPS→HTTP navigations. Set `false` to omit the header.
   */
  referrerPolicy?: ReferrerPolicy | false;

  /**
   * Sends `X-Content-Type-Options: nosniff`, so browsers refuse to run a
   * response as a script or stylesheet unless its `Content-Type` says so.
   * Defaults to `true`; set `false` to omit the header.
   */
  noSniff?: boolean;
  /**
   * Origins allowed to read this app's responses from a browser (CORS).
   *
   * Browsers block a cross-origin `fetch` unless the response carries a
   * matching `Access-Control-Allow-Origin`. The common case is Expo Web, which
   * Metro serves on a different port from the API — a different port is a
   * different origin, so every method call is blocked without this.
   *
   * Scope: this covers your module routes, the framework's own API routes
   * (method calls and the OAuth endpoints), and WebSocket connections. SSR
   * pages and static assets are excluded, so a listed origin can call your
   * API and open WebSockets, but cannot read your rendered pages with
   * credentials.
   *
   * The scope is derived from the routes actually registered, not matched by
   * path prefix: module routes carry no framework-imposed prefix (the docs'
   * example mounts `/todos` at the root), so a prefix rule would silently drop
   * CORS from the user-defined routes that most need it.
   *
   * Each entry must be an exact origin (`scheme://host[:port]`); patterns and
   * wildcards are not supported, since the response header carries one concrete
   * origin. Entries are normalized (trimmed, lowercased, default port and
   * trailing slash dropped) to match what browsers send, and anything that is
   * not a valid origin throws at startup rather than silently never matching.
   *
   * The matched origin is echoed back rather than `*`, and
   * `Access-Control-Allow-Credentials` is sent, so the browser will expose a
   * credentialed response to JS. Note this only covers same-site requests: the
   * auth cookie is `SameSite=Lax`, so a genuinely cross-site caller
   * (`app.example.com` → `api.other.com`) never has the cookie attached in the
   * first place, regardless of this setting. The Expo Web case works because
   * `localhost:8081` and `localhost:3000` differ only by port, and port is not
   * part of a site.
   *
   * Listed origins are also the only foreign origins allowed to call methods,
   * invoke the OAuth linking endpoints, or connect over WebSocket from a
   * browser. Those paths act as the signed-in user, so a browser request (with
   * 403) or WebSocket handshake from any other origin — including a sibling
   * subdomain of the same site — is rejected. List only origins you trust to act
   * on behalf of your users.
   *
   * Opt-in by design: when unset, no CORS headers are sent at all. Deployments
   * that already add CORS at a proxy or router therefore stay untouched — a
   * duplicated `Access-Control-Allow-Origin` is invalid and would break them.
   *
   * Same-origin browser clients and native iOS/Android clients that send no
   * `Origin` header need no configuration (and native clients do not enforce
   * CORS).
   */
  allowedOrigins?: string[];

  /**
   * IP addresses or CIDR ranges of reverse proxies that are allowed to supply
   * the client IP through `X-Forwarded-For`. This uses Express's `trust proxy`
   * address syntax, which also supports the named ranges `loopback`,
   * `linklocal`, and `uniquelocal`.
   *
   * When neither this option nor `MODELENCE_TRUSTED_PROXIES` is set, only
   * private-network proxies (`['loopback', 'linklocal', 'uniquelocal']`) are
   * trusted by default, so direct public callers cannot forge forwarding
   * headers. Apps behind a proxy with a public IP (such as Cloudflare) must
   * configure this option or `MODELENCE_TRUSTED_PROXIES` with the proxy's
   * addresses, and apps exposed directly without any proxy can set `[]`. Once
   * configured,
   * `connectionInfo.ip` is resolved by walking the proxy chain from the app
   * toward the client and stopping at the first untrusted address. This keeps a
   * caller from choosing its rate-limit identity by prepending a forged
   * `X-Forwarded-For` value.
   *
   * When `MODELENCE_TRUSTED_PROXIES` is also set, as on Modelence Cloud, both
   * lists are trusted: the variable names the platform's proxies, and this
   * option adds the app's own, such as a proxy in front of the platform.
   *
   * @example
   * ```typescript
   * trustedProxies: ['loopback', '10.0.0.0/8']
   * ```
   */
  trustedProxies?: string | string[];

  /**
   * Name of a single-value header the trusted proxy sets to the originating
   * client IP, used instead of walking the `X-Forwarded-For` chain.
   *
   * Cloudflare recommends reading `CF-Connecting-IP` (or `True-Client-IP` on
   * Enterprise plans) rather than `X-Forwarded-For`, because Cloudflare
   * *appends* to an inbound `X-Forwarded-For` instead of overwriting it, while
   * these headers always carry exactly one address.
   *
   * This header is only read when the immediate peer is a trusted proxy, so
   * `trustedProxies` (or `MODELENCE_TRUSTED_PROXIES`) must also be configured
   * with the proxy's addresses. Without that, a direct caller could set the
   * header themselves and choose their own rate-limit identity. When the peer
   * is untrusted or the header is absent, the IP falls back to the normal
   * `trust proxy` resolution.
   *
   * @example
   * ```typescript
   * // Behind Cloudflare, with Cloudflare's published ranges trusted:
   * clientIpHeader: 'cf-connecting-ip'
   * ```
   */
  clientIpHeader?: string;

  /**
   * The largest JSON body a query or mutation call accepts, as a number of
   * bytes or a size such as `'256kb'` or `'1mb'`. A larger call is refused
   * with 413 before any method runs. Defaults to `'16mb'`.
   *
   * Lower it when no method takes large arguments: it bounds how much any
   * caller can make the server read and parse per call. Custom routes set
   * their own limits through their `body` option.
   *
   * @example
   * ```typescript
   * methodBodyLimit: '256kb'
   * ```
   */
  methodBodyLimit?: string | number;
};

let securityConfig: SecurityConfig = Object.freeze({});

// The strings `bytes` reads as written: a whole number of bytes, or a size with
// a unit. Anything else it reads with parseInt, so '1.5' or '1mb2' would
// silently become 1 byte.
const BODY_LIMIT_PATTERN = /^(?:\d+|\d+(?:\.\d+)? *(?:kb|mb|gb|tb|pb))$/i;

/**
 * Reads the limit with `bytes`, the parser Express's body parser uses, and
 * returns the byte count, so the limit Express enforces is the one checked here.
 */
function normalizeMethodBodyLimit(limit: string | number): number {
  const trimmed = typeof limit === 'string' ? limit.trim() : null;
  const isWellFormed =
    typeof limit === 'number' || (trimmed !== null && BODY_LIMIT_PATTERN.test(trimmed));
  const parsed = trimmed !== null ? bytes.parse(trimmed) : limit;
  if (!isWellFormed || typeof parsed !== 'number' || !Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(
      `Invalid security.methodBodyLimit ${JSON.stringify(limit)}: expected a positive whole ` +
        "number of bytes or a size such as '256kb' or '1mb'."
    );
  }
  return parsed;
}

/**
 * Canonicalizes a configured origin into the form browsers actually send in the
 * `Origin` header, so the middleware can match it with a plain string compare.
 *
 * Browsers lowercase the scheme and host, omit the default port, and never
 * include a path — so `http://LOCALHOST:8081` and `http://localhost:8081/` must
 * both collapse to `http://localhost:8081` or they would silently never match.
 *
 * Throws rather than skipping a bad entry: a typo here surfaces to the developer
 * as an opaque CORS failure in the browser with nothing logged server-side, so
 * failing at startup is the only place it is cheap to diagnose.
 */
function normalizeOrigin(entry: string): string {
  if (typeof entry !== 'string' || entry.trim() === '') {
    throw new Error(
      `Invalid security.allowedOrigins entry: expected a non-empty string, received ${JSON.stringify(entry)}.`
    );
  }

  const trimmed = entry.trim();

  // Called out separately from the generic parse failure below: '*' is a
  // plausible guess that would parse as neither an origin nor a URL, and the
  // reason it is unsupported (credentialed requests) is worth stating.
  if (trimmed === '*') {
    throw new Error(
      "Invalid security.allowedOrigins entry '*': wildcards are not supported, since the " +
        'response echoes one concrete origin to keep credentialed requests working. ' +
        'List each allowed origin explicitly.'
    );
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(
      `Invalid security.allowedOrigins entry ${JSON.stringify(entry)}: expected an origin of the ` +
        "form 'scheme://host[:port]' (for example 'http://localhost:8081')."
    );
  }

  // URL keeps userinfo and a query/fragment out of `origin`, so they would be
  // silently dropped rather than rejected. Reject them: they signal the author
  // meant something the allowlist cannot express.
  if (url.username || url.password) {
    throw new Error(
      `Invalid security.allowedOrigins entry ${JSON.stringify(entry)}: an origin must not carry credentials.`
    );
  }
  if (url.search || url.hash) {
    throw new Error(
      `Invalid security.allowedOrigins entry ${JSON.stringify(entry)}: an origin must not carry a query or fragment.`
    );
  }
  // Checked before the path rule below: for a non-special scheme the whole
  // opaque body lands in `pathname`, so the path rule would fire first and
  // suggest the useless 'null' origin. `localhost:8081` (no scheme) parses this
  // way too, which is exactly the typo worth naming clearly.
  //
  // Non-special schemes (and opaque ones like `data:`) serialize as 'null',
  // which would otherwise match the opaque origin sandboxed iframes send.
  if (url.origin === 'null') {
    throw new Error(
      `Invalid security.allowedOrigins entry ${JSON.stringify(entry)}: expected an origin of the ` +
        "form 'scheme://host[:port]' (for example 'http://localhost:8081'). " +
        `Scheme ${JSON.stringify(url.protocol.replace(':', ''))} does not form a comparable origin.`
    );
  }
  // `*` is a legal URL hostname character, so `https://*.example.com` parses and
  // would be stored as-is. Browsers never send a literal `*` in `Origin`, so the
  // entry could only ever fail to match — the same silent CORS failure the bare
  // '*' check above exists to prevent.
  if (url.hostname.includes('*')) {
    throw new Error(
      `Invalid security.allowedOrigins entry ${JSON.stringify(entry)}: wildcards are not supported, ` +
        'since the response echoes one concrete origin to keep credentialed requests working. ' +
        'List each allowed origin explicitly.'
    );
  }
  // A bare origin parses with pathname '/' — anything longer is a real path.
  if (url.pathname !== '/') {
    throw new Error(
      `Invalid security.allowedOrigins entry ${JSON.stringify(entry)}: an origin must not include a path. ` +
        `Use ${JSON.stringify(url.origin)} instead.`
    );
  }

  // `URL.origin` is exactly the serialization browsers send: lowercased, default
  // port dropped, no trailing slash.
  return url.origin;
}

function normalizeAllowedOrigins(allowedOrigins: string[]): string[] {
  if (!Array.isArray(allowedOrigins)) {
    throw new Error(
      `Invalid security.allowedOrigins: expected an array of origin strings, received ${JSON.stringify(allowedOrigins)}.`
    );
  }
  return allowedOrigins.map(normalizeOrigin);
}

export function setSecurityConfig(newSecurityConfig: SecurityConfig) {
  const { allowedOrigins, scriptSrc, hsts, referrerPolicy, noSniff, methodBodyLimit } =
    newSecurityConfig;
  const validated: SecurityConfig = {
    ...newSecurityConfig,
    ...(allowedOrigins && { allowedOrigins: normalizeAllowedOrigins(allowedOrigins) }),
    ...(scriptSrc && { scriptSrc: normalizeScriptSrc(scriptSrc) }),
    ...(hsts !== undefined && { hsts: normalizeHsts(hsts) }),
    ...(referrerPolicy !== undefined && {
      referrerPolicy: normalizeReferrerPolicy(referrerPolicy),
    }),
    ...(noSniff !== undefined && { noSniff: normalizeNoSniff(noSniff) }),
    ...(methodBodyLimit !== undefined && {
      methodBodyLimit: normalizeMethodBodyLimit(methodBodyLimit),
    }),
  };
  securityConfig = Object.freeze(Object.assign({}, securityConfig, validated));
}

export function getSecurityConfig() {
  return securityConfig;
}
