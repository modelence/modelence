import googleAuthRouter from '@/auth/providers/google';
import githubAuthRouter from '@/auth/providers/github';
import { runMethod } from '@/methods';
import { getResponseTypeMap, sanitizeResult } from '@/methods/serialize';
import { createRouteHandler } from '@/routes/handler';
import { HttpMethod } from '@/server';
import { logError, logInfo } from '@/telemetry';
import cookieParser from 'cookie-parser';
import express, { Request, Response } from 'express';
import http from 'http';
import z from 'zod';
import type { AppServer } from '../types';
import { authenticate } from '../auth';
import { getUnauthenticatedRoles } from '../auth/role';
import { getMongodbUri } from '../db/client';
import { ModelenceError, ValidationError } from '../error';
import { Module } from './module';
import { isSetupRequired } from './setupStatus';
import { ConnectionInfo } from '@/methods/types';
import { ServerChannel } from '@/websocket/serverChannel';
import { getSecurityConfig } from './securityConfig';
import { buildSecurityHeaders } from './securityHeaders';
import { crossOriginProtection, handleJsonBodyErrors, requireJsonBody } from './requestGuards';
import { getWebsocketConfig } from './websocketConfig';
import { getConfig } from '@/config/server';
import { getLocalSiteUrl } from '@/config/local';
import { clearAuthTokenCookie, issueLinkNonce } from '@/auth/session';
import { configureTrustedProxies, getClientIp, isTrustedProxyPeer } from './clientIp';

// How much of a method call's JSON body is read when security.methodBodyLimit is unset.
const DEFAULT_METHOD_BODY_LIMIT = '16mb';

function getBodyParserMiddleware(config?: {
  json?: boolean | { limit?: string };
  urlencoded?: boolean | { limit?: string; extended?: boolean };
  raw?: boolean | { limit?: string; type?: string | string[] };
}) {
  const middlewares: express.RequestHandler[] = [];

  if (!config) {
    // Default: apply JSON and urlencoded parsing
    middlewares.push(express.json({ limit: '16mb' }));
    middlewares.push(express.urlencoded({ extended: true, limit: '16mb' }));
    return middlewares;
  }

  // Handle JSON parsing
  if (config.json !== false) {
    const jsonOptions = typeof config.json === 'object' ? config.json : { limit: '16mb' };
    middlewares.push(express.json(jsonOptions));
  }

  // Handle URL-encoded parsing
  if (config.urlencoded !== false) {
    const urlencodedOptions =
      typeof config.urlencoded === 'object' ? config.urlencoded : { extended: true, limit: '16mb' };
    middlewares.push(express.urlencoded(urlencodedOptions));
  }

  // Handle raw body parsing
  if (config.raw) {
    const rawOptions = typeof config.raw === 'object' ? config.raw : {};
    const defaultRawOptions = {
      limit: rawOptions.limit || '16mb',
      type: rawOptions.type || '*/*',
    };
    middlewares.push(express.raw(defaultRawOptions));
  }

  return middlewares;
}

function registerModuleRoutes(
  app: express.Application,
  modules: Module[],
  cors: express.RequestHandler
) {
  for (const module of modules) {
    for (const route of module.routes) {
      const { path, handlers, body, auth } = route;
      const middlewares = getBodyParserMiddleware(body);

      Object.entries(handlers).forEach(([method, handler]) => {
        // CORS first: it only sets response headers and always calls next(), so
        // it must not sit behind a body parser that could reject the request
        // before the headers are attached.
        app[method as HttpMethod](
          path,
          cors,
          ...middlewares,
          createRouteHandler(method, path, handler, auth)
        );
      });
    }
  }
}

let globalProcessListenersRegistered = false;

function handleAuthRequest(
  handler: (req: Request, res: Response) => Promise<void>
): express.RequestHandler {
  return async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (error) {
      if (error instanceof ModelenceError) {
        res.status(error.status).send(error.message);
      } else {
        next(error);
      }
    }
  };
}

export async function startServer(
  server: AppServer,
  {
    combinedModules,
    channels,
  }: {
    combinedModules: Module[];
    channels: ServerChannel[];
  }
) {
  const app = express();

  configureTrustedProxies(app);

  app.use(cookieParser());

  // Security headers belong on every response, SSR pages included, so this
  // one stays global.
  app.use(securityHeadersMiddleware());
  // Preflights only. The matching response headers are attached per-route below,
  // which keeps SSR pages and static assets out of CORS scope.
  app.use(corsPreflightMiddleware());

  const cors = corsRouteMiddleware();

  // Register module routes first (with per-route body parser config)
  registerModuleRoutes(app, combinedModules, cors);

  // The routes below act as the user identified by the authToken cookie, so a
  // page on a sibling subdomain must not be able to trigger them with a plain
  // form post (see requestGuards). They read their own JSON body, after the
  // guards and before the global parsers further down, so a refused request
  // is never read and a method call is read only up to methodBodyLimit.
  const cookieAuthGuards = [
    crossOriginProtection(),
    requireJsonBody(),
    express.json({ limit: getSecurityConfig().methodBodyLimit ?? DEFAULT_METHOD_BODY_LIMIT }),
    handleJsonBodyErrors(),
  ];

  // Browser OAuth linking: set httpOnly cookie so the authToken never travels in a URL.
  app.post(
    '/api/_internal/auth/set-link-cookie',
    cors,
    ...cookieAuthGuards,
    handleAuthRequest(async (req: Request, res: Response) => {
      const { session } = await getCallContext(req, res);

      if (!session?.userId) {
        res.status(401).json({ error: 'Not authenticated' });
        return;
      }

      res.cookie('oauthLinkToken', session.authToken, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/api/_internal/auth/',
        maxAge: 10 * 60 * 1000, // 10 minutes
      });

      res.json({ ok: true });
    })
  );

  // React Native OAuth linking: issues a single-use nonce the app puts in the OAuth URL.
  app.post(
    '/api/_internal/auth/issue-link-nonce',
    cors,
    ...cookieAuthGuards,
    handleAuthRequest(async (req: Request, res: Response) => {
      const { session } = await getCallContext(req, res);

      if (!session?.userId) {
        res.status(401).json({ error: 'Not authenticated' });
        return;
      }

      const nonce = await issueLinkNonce(String(session.userId));
      res.json({ nonce });
    })
  );

  app.post(
    '/api/_internal/method/:methodName(*)',
    cors,
    ...cookieAuthGuards,
    async (req: Request, res: Response) => {
      const methodName = req.params.methodName as string;
      try {
        const context = await getCallContext(req, res);
        const result = sanitizeResult(await runMethod(methodName, req.body.args, context));
        res.json({
          data: result,
          typeMap: getResponseTypeMap(result),
        });
      } catch (error) {
        handleMethodError(res, methodName, error);
      }
    }
  );

  // Global body parsing for the routes registered from here on
  app.use(express.json({ limit: '16mb' }));
  app.use(express.urlencoded({ extended: true, limit: '16mb' }));

  // Both OAuth routers register only under this prefix, so one mount covers
  // every route they add, including the callbacks.
  app.use('/api/_internal/auth', cors);
  app.use(googleAuthRouter());
  app.use(githubAuthRouter());

  const httpServer = http.createServer(app);

  // Keep-alive must exceed the idle timeout of any load balancer in front of the
  // app, or Node destroys pooled sockets the LB still considers live and requests
  // dispatched onto them fail with intermittent 502s. Node's stock default is 5s,
  // below every common LB idle timeout (AWS ALB defaults to 60s). This is the
  // post-response idle timeout only; it never applies to an in-flight request.
  const keepAliveTimeoutMs = Number(process.env.MODELENCE_KEEP_ALIVE_TIMEOUT_MS) || 65000;
  httpServer.keepAliveTimeout = keepAliveTimeoutMs;
  // Must exceed keepAliveTimeout, or requests whose headers are still in flight
  // when keep-alive expires are dropped (nodejs/node#27363).
  httpServer.headersTimeout = keepAliveTimeoutMs + 5000;

  await server.init({ httpServer });

  if (server.middlewares) {
    app.use(server.middlewares());
  }

  app.all('*', (req: Request, res: Response, next) => {
    Promise.resolve(server.handler(req, res)).catch(next);
  });

  if (!globalProcessListenersRegistered) {
    globalProcessListenersRegistered = true;
    // Crash diagnostics must remain visible even when the log level is misconfigured.
    process.on('unhandledRejection', (reason, promise) => {
      console.error('Unhandled Promise Rejection:', { error: reason, promise });
    });

    // Global uncaught exceptions
    process.on('uncaughtException', (error) => {
      console.error('Uncaught Exception:', { error });
      console.trace('Full application stack:'); // Additional context
    });
  }

  const websocketProvider = getWebsocketConfig()?.provider;
  if (websocketProvider) {
    void websocketProvider.init({
      httpServer,
      channels,
    });
  }

  const port = process.env.MODELENCE_PORT || process.env.PORT || 3000;
  httpServer.listen(port, () => {
    logInfo(`Application started`, { source: 'app' });
    const siteUrl = getConfig('_system.site.url') || getLocalSiteUrl();
    console.log(`\nApplication started on ${siteUrl}\n`);

    // The browser shows the setup screen in this state (see
    // client/SetupScreen); say the same thing here for anyone who only sees
    // the terminal — a developer glancing at logs, or a coding agent running
    // the dev server.
    if (isSetupRequired()) {
      console.log(
        'This project is not connected to a backend yet, so the app serves setup instructions instead of its UI.\n' +
          'To connect it to Modelence Cloud, run `npx modelence@latest setup` and restart the dev server.\n'
      );
    }
  });
}

export async function getCallContext(req: Request, res: Response | null = null) {
  const path = (req.path ?? req.url ?? '').split('?')[0];

  const isOAuthCallback = path.startsWith('/api/_internal/auth/') && path.endsWith('/callback');

  const body = (req.body ?? {}) as Record<string, unknown>;

  const authToken = z
    .string()
    .nullish()
    .transform((val) => val ?? null)
    .parse(
      req.cookies.authToken ||
        (isOAuthCallback ? req.cookies.oauthLinkToken : null) ||
        body.authToken
    );

  const clientInfo = z
    .object({
      screenWidth: z.number(),
      screenHeight: z.number(),
      windowWidth: z.number(),
      windowHeight: z.number(),
      pixelRatio: z.number(),
      orientation: z.string().nullable(),
    })
    .nullish()
    .parse(body.clientInfo) ?? {
    screenWidth: 0,
    screenHeight: 0,
    windowWidth: 0,
    windowHeight: 0,
    pixelRatio: 1,
    orientation: null,
  };

  const connectionInfo: ConnectionInfo = {
    ip: getClientIp(req),
    userAgent: req.get('user-agent'),
    acceptLanguage: req.get('accept-language'),
    referrer: req.get('referrer'),
    baseUrl: getRequestBaseUrl(req),
  };

  const hasDatabase = Boolean(getMongodbUri());
  if (hasDatabase) {
    // Only _system.session.init returns a new token to the client, and it saves
    // the session itself. Other requests must not leave unusable records.
    const { session, user, roles } = await authenticate(authToken, { persistNewSession: false });

    // Clear stale authToken cookies when the request is unauthenticated. If a
    // slow request raced a concurrent login, this clear might wipe the new
    // cookie, but the client falls back to its stored token.
    if (res && req.cookies?.authToken && !user) {
      clearAuthTokenCookie(res);
    }
    return {
      clientInfo,
      connectionInfo,
      session,
      user,
      roles,
      req,
      res,
    };
  }

  return {
    clientInfo,
    connectionInfo,
    session: null,
    user: null,
    roles: getUnauthenticatedRoles(),
    req,
    res,
  };
}

function handleMethodError(res: Response, methodName: string, rawError: unknown) {
  // TODO: add an option to silence these error console logs, especially when Elastic logs are configured

  const error = isZodError(rawError) ? toValidationError(rawError, methodName) : rawError;

  if (error instanceof ModelenceError) {
    if (error.status >= 500 && error.status < 600) {
      logError('Error calling method:', { error, methodName });
    }
    // Surface a machine-readable code (when present) via a header so clients can
    // branch on the error kind without parsing the human-readable message. The
    // response body is left as the message text to preserve the existing format.
    if (error.code) {
      res.setHeader('X-Modelence-Error-Code', error.code);
    }
    res.status(error.status).send(error.message);
    return;
  }

  logError('Error calling method:', { error, methodName });
  res.status(500).send(error instanceof Error ? error.message : String(error));
}

type ZodIssueLike = { path: PropertyKey[]; message: string };
type ZodErrorLike = { name: string; issues: ZodIssueLike[] };

// Apps may bring their own zod (3 or 4, classic or mini) rather than the copy bundled
// with the framework, so `instanceof` can't be used. Every version exposes `issues`;
// zod 3 and zod 4 classic name the error `ZodError`, zod 4 mini names it `$ZodError`.
// Zod 4 errors constructed directly (`new z.ZodError(issues)`) don't extend `Error`,
// so only the shape is checked.
const ZOD_ERROR_NAMES = new Set(['ZodError', '$ZodError']);

function isZodError(error: unknown): error is ZodErrorLike {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    typeof error.name === 'string' &&
    ZOD_ERROR_NAMES.has(error.name) &&
    'issues' in error &&
    Array.isArray(error.issues)
  );
}

function toValidationError(zodError: ZodErrorLike, methodName: string): ValidationError {
  try {
    return new ValidationError(formatZodIssues(zodError.issues) || 'Validation failed');
  } catch (parsingError) {
    logError('Error parsing Zod error:', { error: parsingError, methodName });
    return new ValidationError('Validation failed');
  }
}

// Mirrors zod's `flatten()`: issues are grouped by their top-level field, and issues
// without a path (e.g. object-level refinements) are listed after the field messages.
function formatZodIssues(issues: ZodIssueLike[]): string {
  const fieldErrors = new Map<string, string[]>();
  const formErrors: string[] = [];

  for (const issue of issues) {
    if (issue.path.length === 0) {
      formErrors.push(issue.message);
      continue;
    }
    const field = String(issue.path[0]);
    fieldErrors.set(field, [...(fieldErrors.get(field) ?? []), issue.message]);
  }

  const fieldMessages = [...fieldErrors].map(
    ([field, messages]) => `${field}: ${messages.join(', ')}`
  );
  return [...fieldMessages, ...formErrors].join('; ');
}

function securityHeadersMiddleware(): express.RequestHandler {
  const headers = buildSecurityHeaders(getSecurityConfig(), {
    dev: process.env.NODE_ENV !== 'production',
  });

  return (_req, res, next) => {
    for (const [name, value] of headers) {
      res.setHeader(name, value);
    }
    next();
  };
}

/**
 * Applies the CORS response headers for a single request, returning whether the
 * request's Origin is allowed.
 *
 * Shared by the preflight and per-route middlewares so an allowed origin gets
 * exactly the same headers whether the browser is preflighting or making the
 * real call — a mismatch between the two is invisible in tests and shows up as
 * an intermittent browser-only failure.
 */
function applyCorsHeaders(
  req: express.Request,
  res: express.Response,
  allowed: Set<string>
): boolean {
  // Set before the match check, not inside it: a response sent to a
  // disallowed origin (or to a request with no Origin at all) still depends on
  // Origin, and without Vary a CDN or shared proxy may cache that
  // header-less response and later replay it to an allowed origin.
  // res.vary appends and dedupes, so a Vary set by static/compression
  // middleware further down the stack survives — setHeader would clobber it.
  res.vary('Origin');

  const origin = req.headers.origin;
  const isAllowed = typeof origin === 'string' && allowed.has(origin);
  if (!isAllowed) {
    return false;
  }

  // Echo the matched origin rather than '*': a wildcard is rejected by
  // browsers on credentialed requests, which the cookie-based web flows use.
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  // Reflect what the preflight asked for, falling back to the only header
  // method calls send. A custom route taking e.g. Authorization would
  // otherwise be blocked before its handler ever ran.
  const requestedHeaders = req.headers['access-control-request-headers'];
  res.setHeader(
    'Access-Control-Allow-Headers',
    typeof requestedHeaders === 'string' ? requestedHeaders : 'Content-Type'
  );
  // Covers every verb RouteDefinition's HttpMethod allows, so a custom
  // route is not silently blocked by a preflight the framework rejects.
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
  // Browsers expose only a small safelist of response headers to JS. Without
  // this the error-code header is hidden cross-origin, so MethodError.code
  // silently becomes undefined and clients cannot branch on the error kind.
  res.setHeader('Access-Control-Expose-Headers', 'X-Modelence-Error-Code');
  return true;
}

/**
 * Answers CORS preflights. Mounted globally, unlike the per-route header
 * middleware: a preflight must be answered before route dispatch, and Express
 * does not reliably match `OPTIONS /todos` against a `.get('/todos')`
 * registration. Scoping this per-route would leave those preflights to fall
 * through to the SSR catch-all, which answers them with HTML.
 *
 * It only ever handles preflights, so it never adds headers to a real response —
 * that stays the per-route middleware's job, which is what keeps SSR and static
 * responses out of scope.
 */
function corsPreflightMiddleware(): express.RequestHandler {
  const { allowedOrigins } = getSecurityConfig();
  const allowed = new Set(allowedOrigins ?? []);

  return (req, res, next) => {
    // Opt-in only. With no configured origins this is a no-op, so deployments
    // that add CORS at a proxy/router keep exactly one Access-Control-Allow-Origin
    // header — a duplicate is invalid and browsers reject the response outright.
    //
    // A preflight is OPTIONS *plus* Access-Control-Request-Method. Matching on
    // the method alone would swallow every other OPTIONS request: HttpMethod
    // lets a module register an `options` (or `all`/`use`) handler, and this is
    // mounted ahead of those routes, so a plain OPTIONS must fall through to
    // them rather than be answered here.
    const isPreflight =
      req.method === 'OPTIONS' && typeof req.headers['access-control-request-method'] === 'string';
    if (allowed.size === 0 || !isPreflight) {
      next();
      return;
    }

    const isAllowed = applyCorsHeaders(req, res, allowed);
    // Allow-Headers is reflected from the request, so the preflight result
    // depends on this header too and must not be cached across requests that
    // ask for different ones.
    res.vary('Access-Control-Request-Headers');
    if (isAllowed) {
      // Every method call sends Content-Type: application/json, so every one
      // is preflighted. Without Max-Age browsers re-preflight constantly
      // (Chrome defaults to 5s), doubling the request count. 600s is under
      // Chrome's 7200s cap and Firefox's 86400s cap, so it applies as given.
      res.setHeader('Access-Control-Max-Age', '600');
    }
    res.sendStatus(isAllowed ? 204 : 403);
  };
}

/**
 * Adds CORS headers to a real (non-preflight) response.
 *
 * Attached to the app's route surface — module routes and the framework's own
 * API routes — rather than mounted globally, so an allowlisted origin can call
 * the API without also being able to read SSR pages and static assets with
 * credentials. The scope is derived from the routes actually registered rather
 * than matched by path pattern: module routes carry no framework-imposed prefix
 * (the docs' example mounts `/todos` at the root), so no pattern could express
 * "the API" without silently missing user-defined routes.
 */
function corsRouteMiddleware(): express.RequestHandler {
  const { allowedOrigins } = getSecurityConfig();
  const allowed = new Set(allowedOrigins ?? []);

  return (req, res, next) => {
    if (allowed.size > 0) {
      applyCorsHeaders(req, res, allowed);
    }
    next();
  };
}

function getRequestBaseUrl(req: Request): string {
  // Behind a reverse proxy the inbound Host header / connection protocol can
  // reflect the internal container address rather than the public URL. Honor
  // X-Forwarded-Host (its first comma-separated value is the client-facing
  // one) only from a trusted proxy, as Express does for the protocol: a direct
  // caller could otherwise point the base URL at any host.
  //
  // This value is still request-derived, so links that carry a credential
  // must not be built from it — they use `requireSiteUrl`.
  const forwardedHost = isTrustedProxyPeer(req) ? req.headers['x-forwarded-host'] : undefined;
  const host =
    (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost?.split(',')[0])?.trim() ||
    req.get('host');

  // Do not parse X-Forwarded-Proto directly: `req.protocol` already resolves it
  // through the `trust proxy` setting, so an untrusted caller cannot influence
  // the base URL used for auth callbacks and emails.
  return `${req.protocol}://${host}`;
}
