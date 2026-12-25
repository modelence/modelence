import { describe, expect, test, beforeEach, afterEach, vi } from 'vitest';
import type { Mock, MockedFunction } from 'vitest';
import { ObjectId } from 'mongodb';
import type { Request, Response, RequestHandler } from 'express';
import type { AppServer, ExpressMiddleware } from '../types';
import { ServerChannel } from '@/websocket/serverChannel';
import { Module } from './module';
import type { RouteAuthOptions, RouteHandler } from '@/routes/types';

// Type definitions for test mocks
type MockExpressApp = {
  set: Mock;
  use: Mock;
  post: Mock;
  get: Mock;
  put: Mock;
  patch: Mock;
  delete: Mock;
  all: Mock;
};

type MockHttpServer = {
  listen: Mock;
};

type MockAppServer = AppServer & {
  init: MockedFunction<AppServer['init']>;
  handler: MockedFunction<AppServer['handler']>;
  middlewares?: MockedFunction<NonNullable<AppServer['middlewares']>>;
};

type ExpressRouteHandler = RequestHandler;

const createMockServer = (): MockAppServer => ({
  init: vi.fn<AppServer['init']>(async () => {}),
  handler: vi.fn<AppServer['handler']>(),
});

const mockAuthenticate = vi.fn();
const mockGetUnauthenticatedRoles = vi.fn();
const mockGetMongodbUri = vi.fn();
const mockGetClient = vi.fn();
const mockConnect = vi.fn();
const mockRequireAccess = vi.fn();
const mockHasAccess = vi.fn();
const mockHasPermission = vi.fn();
const mockGetDefaultAuthenticatedRoles = vi.fn();
const mockInitRoles = vi.fn();
const mockRunMethod =
  vi.fn<
    (methodName: string, args: unknown, context: unknown) => Promise<Record<string, unknown>>
  >();
const mockGetResponseTypeMap = vi.fn<(result: unknown) => Record<string, string>>();
const mockCreateRouteHandler =
  vi.fn<
    (method: string, path: string, handler: unknown, auth?: RouteAuthOptions) => RequestHandler
  >();
const mockGoogleAuthRouter = vi.fn();
const mockGithubAuthRouter = vi.fn();
const mockLogInfo = vi.fn();
const mockLogError = vi.fn();
const mockGetSecurityConfig = vi.fn();
const mockGetWebsocketConfig = vi.fn();
const mockExpressJson = vi.fn();
const mockExpressUrlencoded = vi.fn();
const mockExpressRaw = vi.fn();
const mockCookieParser = vi.fn();
const mockHttpCreateServer = vi.fn();

vi.doMock('../auth', () => ({
  authenticate: mockAuthenticate,
}));

vi.doMock('../auth/role', () => ({
  getUnauthenticatedRoles: mockGetUnauthenticatedRoles,
  requireAccess: mockRequireAccess,
  hasAccess: mockHasAccess,
  hasPermission: mockHasPermission,
  getDefaultAuthenticatedRoles: mockGetDefaultAuthenticatedRoles,
  initRoles: mockInitRoles,
}));

vi.doMock('../db/client', () => ({
  getMongodbUri: mockGetMongodbUri,
  getClient: mockGetClient,
  connect: mockConnect,
}));

vi.doMock('@/methods', () => ({
  runMethod: mockRunMethod,
}));

vi.doMock('@/methods/serialize', () => ({
  getResponseTypeMap: mockGetResponseTypeMap,
  sanitizeResult: (result: unknown) => result,
}));

vi.doMock('@/routes/handler', () => ({
  createRouteHandler: mockCreateRouteHandler,
}));

vi.doMock('@/auth/providers/google', () => ({
  default: mockGoogleAuthRouter,
}));

vi.doMock('@/auth/providers/github', () => ({
  default: mockGithubAuthRouter,
}));

vi.doMock('@/telemetry', () => ({
  logInfo: mockLogInfo,
  logError: mockLogError,
}));

vi.doMock('./securityConfig', () => ({
  getSecurityConfig: mockGetSecurityConfig,
}));

vi.doMock('./websocketConfig', () => ({
  getWebsocketConfig: mockGetWebsocketConfig,
}));

let mockExpressApp: MockExpressApp;
const createExpressAppMock = (): MockExpressApp => ({
  set: vi.fn(),
  use: vi.fn(),
  post: vi.fn(),
  get: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
  all: vi.fn(),
});

type MiddlewareFn = (req: unknown, res: unknown, next: () => void) => void;

function findSecurityMiddleware(app: MockExpressApp): MiddlewareFn | undefined {
  for (const call of app.use.mock.calls) {
    const fn = call[0];
    if (typeof fn !== 'function') continue;
    const mockRes = { setHeader: vi.fn() };
    (fn as MiddlewareFn)({}, mockRes, () => {});
    const setsCSP = mockRes.setHeader.mock.calls.some(
      (args: unknown[]) => args[0] === 'Content-Security-Policy'
    );
    if (setsCSP) return fn as MiddlewareFn;
  }
  return undefined;
}

// Middleware responses need `vary` alongside `setHeader`: the CORS middleware
// calls res.vary('Origin') so a shared cache cannot replay one origin's
// response to another, and Express provides it on the real response object.
function createMockRes() {
  const res = {
    setHeader: vi.fn(),
    sendStatus: vi.fn(),
    vary: vi.fn(),
    status: vi.fn(),
    send: vi.fn(),
  };
  res.status.mockReturnValue(res);
  return res;
}

// A preflight is OPTIONS *plus* Access-Control-Request-Method — the middleware
// discriminates on both, so tests must send both to exercise it.
function preflightReq(headers: Record<string, string> = {}) {
  return {
    method: 'OPTIONS',
    headers: { 'access-control-request-method': 'POST', ...headers },
  };
}

// Locates the global preflight middleware: the only `app.use` entry that
// answers a preflight itself instead of delegating to next().
function findCorsPreflightMiddleware(
  app: MockExpressApp,
  allowedOrigin: string
): MiddlewareFn | undefined {
  for (const call of app.use.mock.calls) {
    const fn = call[0];
    if (typeof fn !== 'function') continue;
    const mockRes = createMockRes();
    (fn as MiddlewareFn)(preflightReq({ origin: allowedOrigin }), mockRes, () => {});
    if (mockRes.sendStatus.mock.calls.length > 0) return fn as MiddlewareFn;
  }
  return undefined;
}

// Locates the per-route CORS middleware by pulling it off a registered route
// rather than off `app.use` — it is no longer mounted globally, which is the
// whole point of scoping CORS to the API surface.
function findCorsRouteMiddleware(
  app: MockExpressApp,
  allowedOrigin: string
): MiddlewareFn | undefined {
  const registrations = [...app.post.mock.calls, ...app.get.mock.calls];
  for (const call of registrations) {
    for (const arg of call.slice(1)) {
      if (typeof arg !== 'function') continue;
      const mockRes = createMockRes();
      const next = vi.fn();
      (arg as MiddlewareFn)({ method: 'POST', headers: { origin: allowedOrigin } }, mockRes, next);
      const setsCors = mockRes.setHeader.mock.calls.some(
        (args: unknown[]) => args[0] === 'Access-Control-Allow-Origin'
      );
      if (setsCors) return arg as MiddlewareFn;
    }
  }
  return undefined;
}

const getRegisteredMethodHandler = (app: MockExpressApp) => {
  const call = app.post.mock.calls.find(([path]) =>
    String(path).includes('/api/_internal/method/')
  );
  if (!call) {
    throw new Error('Method handler not registered');
  }
  // The route handler is always registered last, after any middleware
  // (CORS, body parsers), so index from the end rather than a fixed position.
  return call[call.length - 1] as (req: Request, res: Response) => Promise<unknown>;
};

const getRegisteredSetLinkCookieHandler = (app: MockExpressApp) => {
  const call = app.post.mock.calls.find(([path]) =>
    String(path).includes('/api/_internal/auth/set-link-cookie')
  );
  if (!call) {
    throw new Error('Set-link-cookie handler not registered');
  }
  // The route handler is always registered last, after any middleware
  // (CORS, body parsers), so index from the end rather than a fixed position.
  return call[call.length - 1] as (req: Request, res: Response) => Promise<unknown>;
};

vi.doMock('express', () => {
  const express = vi.fn(() => {
    // Return the app set in beforeEach
    return mockExpressApp || createExpressAppMock();
  }) as Mock & { json: Mock; urlencoded: Mock; raw: Mock };
  express.json = mockExpressJson;
  express.urlencoded = mockExpressUrlencoded;
  express.raw = mockExpressRaw;
  return { default: express };
});

vi.doMock('cookie-parser', () => ({
  default: mockCookieParser,
}));

vi.doMock('http', () => ({
  default: {
    createServer: mockHttpCreateServer,
  },
}));

const { getCallContext, startServer } = await import('./server');

function createRequest(overrides: Partial<Request> & { headers?: Record<string, string> } = {}) {
  const headers = Object.entries(overrides.headers ?? {}).reduce(
    (acc, [key, value]) => ({ ...acc, [key.toLowerCase()]: value }),
    {} as Record<string, string>
  );

  return {
    cookies: {},
    body: {},
    params: {},
    query: {},
    ip: undefined,
    protocol: 'http',
    get: (name: string) => headers[name.toLowerCase()],
    ...overrides,
    headers,
  } as Request;
}

function createTrustingApp(trusted: string[]) {
  // Mirrors how Express exposes its compiled `trust proxy` predicate on
  // `req.app`. Only the exact addresses/ranges used by these tests are matched.
  const trustFn = (addr: string) =>
    trusted.some((entry) => {
      if (entry === 'loopback') {
        return addr === '127.0.0.1' || addr === '::1';
      }
      const [subnet, bits] = entry.split('/');
      if (!bits) {
        return addr === subnet;
      }
      const prefix = subnet
        .split('.')
        .slice(0, Math.floor(Number(bits) / 8))
        .join('.');
      return addr.startsWith(`${prefix}.`);
    });

  return {
    get: (name: string) => (name === 'trust proxy fn' ? trustFn : undefined),
  } as unknown as Request['app'];
}

function createResponse(): Response {
  const res = {
    json: vi.fn(),
    send: vi.fn(),
    status: vi.fn(),
    sendFile: vi.fn(),
    cookie: vi.fn(),
    setHeader: vi.fn(),
  } as unknown as Response;
  (res.status as Mock).mockReturnValue(res);
  return res;
}

describe('app/server getCallContext', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSecurityConfig.mockReturnValue({});
    mockAuthenticate.mockResolvedValue({ session: null, user: null, roles: [] } as never);
    mockGetUnauthenticatedRoles.mockReturnValue(['guest']);
    mockGetMongodbUri.mockReturnValue(undefined);
  });

  test('populates context from database when available', async () => {
    const req = createRequest({
      cookies: { authToken: 'cookie-token' },
      body: {
        clientInfo: {
          screenWidth: 100,
          screenHeight: 100,
          windowWidth: 100,
          windowHeight: 100,
          pixelRatio: 1,
          orientation: 'portrait',
        },
      },
      headers: {
        host: 'localhost:3000',
        'user-agent': 'jest',
        referrer: 'http://example.com',
        'accept-language': 'en-US',
      },
      protocol: 'https',
    });
    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    mockAuthenticate.mockResolvedValue({
      session: { authToken: 'session-token', expiresAt: new Date(), userId: new ObjectId() },
      user: {
        id: '1',
        handle: 'testuser',
        roles: ['user'],
        hasRole: (role: string) => role === 'user',
        requireRole: (role: string) => {
          if (role !== 'user') throw new Error(`Access denied - role '${role}' required`);
        },
      },
      roles: ['user'],
    } as never);

    const ctx = await getCallContext(req, {} as Response);

    expect(mockAuthenticate).toHaveBeenCalledWith('cookie-token', { persistNewSession: false });
    expect(ctx.session?.authToken).toBe('session-token');
    expect(ctx.connectionInfo).toMatchObject({
      baseUrl: 'https://localhost:3000',
      userAgent: 'jest',
      referrer: 'http://example.com',
    });
    expect(ctx.clientInfo.screenWidth).toBe(100);
  });

  test('clears authToken cookie when database returns an unauthenticated or expired session', async () => {
    const clearCookie = vi.fn();
    const res = { clearCookie } as unknown as Response;
    const req = createRequest({
      cookies: { authToken: 'stale-cookie-token' },
      body: {},
      headers: { host: 'localhost:3000' },
      protocol: 'https',
    });
    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    mockAuthenticate.mockResolvedValue({
      session: { authToken: 'new-anon-token', expiresAt: new Date(), userId: null },
      user: null,
      roles: ['guest'],
    } as never);

    await getCallContext(req, res);

    expect(mockAuthenticate).toHaveBeenCalledWith('stale-cookie-token', {
      persistNewSession: false,
    });
    expect(clearCookie).toHaveBeenCalledWith(
      'authToken',
      expect.objectContaining({ httpOnly: true, path: '/' })
    );
  });

  test('does NOT clear authToken cookie when request resolves with an authenticated user', async () => {
    const clearCookie = vi.fn();
    const res = { clearCookie } as unknown as Response;
    const req = createRequest({
      cookies: { authToken: 'valid-user-cookie' },
      body: {},
      headers: { host: 'localhost:3000' },
      protocol: 'https',
    });
    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    mockAuthenticate.mockResolvedValue({
      session: {
        authToken: 'valid-session-token',
        expiresAt: new Date(Date.now() + 60_000),
        userId: 'user-1',
      },
      user: { id: 'user-1', handle: 'demo' },
      roles: ['user'],
    } as never);

    await getCallContext(req, res);

    expect(mockAuthenticate).toHaveBeenCalledWith('valid-user-cookie', {
      persistNewSession: false,
    });
    expect(clearCookie).not.toHaveBeenCalled();
  });

  test('does NOT clear authToken cookie when request has no authToken cookie', async () => {
    const clearCookie = vi.fn();
    const res = { clearCookie } as unknown as Response;
    const req = createRequest({
      cookies: {},
      body: {},
      headers: { host: 'localhost:3000' },
      protocol: 'https',
    });
    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    mockAuthenticate.mockResolvedValue({
      session: { authToken: 'new-anon-token', expiresAt: new Date(), userId: null },
      user: null,
      roles: ['guest'],
    } as never);

    await getCallContext(req, res);

    expect(clearCookie).not.toHaveBeenCalled();
  });

  test('does not trust X-Forwarded-For when the request IP is direct', async () => {
    const req = createRequest({
      body: {
        authToken: 'body-token',
      },
      ip: '::ffff:192.0.2.10',
      headers: {
        'x-forwarded-for': '10.0.0.1, 2.2.2.2',
        host: 'localhost',
      },
      protocol: 'http',
    });
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.session).toBeNull();
    expect(ctx.roles).toEqual(['guest']);
    expect(ctx.connectionInfo.ip).toBe('192.0.2.10');
  });

  test('normalizes direct IP addresses without proxy headers', async () => {
    const req = createRequest({
      ip: '::ffff:192.168.0.10',
      headers: { host: 'localhost' },
    });
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.connectionInfo.ip).toBe('192.168.0.10');
  });

  test('uses authToken from request body when not in cookies', async () => {
    const req = createRequest({
      body: { authToken: 'body-token' },
      headers: { host: 'localhost' },
    });
    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    mockAuthenticate.mockResolvedValue({
      session: { authToken: 'body-token', expiresAt: new Date(), userId: new ObjectId() },
      user: { id: '1', handle: 'testuser', roles: ['user'] },
      roles: ['user'],
    } as never);

    const ctx = await getCallContext(req, {} as Response);

    expect(mockAuthenticate).toHaveBeenCalledWith('body-token', { persistNewSession: false });
    expect(ctx.session?.authToken).toBe('body-token');
  });

  test('handles null authToken', async () => {
    const req = createRequest({
      headers: { host: 'localhost' },
    });
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.session).toBeNull();
    expect(ctx.roles).toEqual(['guest']);
  });

  test('provides default clientInfo when not provided', async () => {
    const req = createRequest({
      headers: { host: 'localhost' },
    });
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.clientInfo).toEqual({
      screenWidth: 0,
      screenHeight: 0,
      windowWidth: 0,
      windowHeight: 0,
      pixelRatio: 1,
      orientation: null,
    });
  });

  test('parses connection info from request headers', async () => {
    const req = createRequest({
      headers: {
        host: 'example.com',
        'user-agent': 'Mozilla/5.0',
        'accept-language': 'en-US,en;q=0.9',
        referrer: 'https://google.com',
      },
      protocol: 'https',
    });
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.connectionInfo).toEqual({
      ip: undefined,
      userAgent: 'Mozilla/5.0',
      acceptLanguage: 'en-US,en;q=0.9',
      referrer: 'https://google.com',
      baseUrl: 'https://example.com',
    });
  });

  test('uses the IP resolved by Express for a trusted proxy chain', async () => {
    const req = createRequest({
      // Express resolves this from the socket and X-Forwarded-For according to
      // the configured trusted proxy addresses.
      ip: '5.6.7.8',
      headers: {
        'x-forwarded-for': '1.2.3.4, 5.6.7.8, 9.10.11.12',
        host: 'localhost',
      },
    });
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.connectionInfo.ip).toBe('5.6.7.8');
  });

  test('ignores X-Forwarded-For when Express resolves no forwarded IP', async () => {
    const req = createRequest({
      headers: { host: 'localhost' },
    });
    req.headers['x-forwarded-for'] = ['1.2.3.4', '5.6.7.8'];
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.connectionInfo.ip).toBeUndefined();
  });

  test('prefers the configured client IP header from a trusted peer', async () => {
    mockGetSecurityConfig.mockReturnValue({
      trustedProxies: ['10.0.0.0/8'],
      clientIpHeader: 'CF-Connecting-IP',
    });
    const req = createRequest({
      // Cloudflare appends to X-Forwarded-For rather than overwriting it, so
      // its left-most value is caller-controlled and must not win.
      ip: '203.0.113.9',
      headers: {
        'cf-connecting-ip': '198.51.100.7',
        'x-forwarded-for': '1.2.3.4, 203.0.113.9',
        host: 'localhost',
      },
    });
    req.socket = { remoteAddress: '10.0.0.5' } as unknown as Request['socket'];
    req.app = createTrustingApp(['10.0.0.0/8']);
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.connectionInfo.ip).toBe('198.51.100.7');
  });

  test('ignores the client IP header when the peer is not a trusted proxy', async () => {
    mockGetSecurityConfig.mockReturnValue({
      trustedProxies: ['10.0.0.0/8'],
      clientIpHeader: 'CF-Connecting-IP',
    });
    const req = createRequest({
      ip: '203.0.113.9',
      headers: {
        // Forged by a caller connecting directly to the application port.
        'cf-connecting-ip': '198.51.100.7',
        host: 'localhost',
      },
    });
    req.socket = { remoteAddress: '203.0.113.9' } as unknown as Request['socket'];
    req.app = createTrustingApp(['10.0.0.0/8']);
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.connectionInfo.ip).toBe('203.0.113.9');
  });

  test('falls back to req.ip when the client IP header is absent', async () => {
    mockGetSecurityConfig.mockReturnValue({
      trustedProxies: ['10.0.0.0/8'],
      clientIpHeader: 'CF-Connecting-IP',
    });
    const req = createRequest({
      ip: '203.0.113.9',
      headers: { host: 'localhost' },
    });
    req.socket = { remoteAddress: '10.0.0.5' } as unknown as Request['socket'];
    req.app = createTrustingApp(['10.0.0.0/8']);
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.connectionInfo.ip).toBe('203.0.113.9');
  });

  test('normalizes an IPv4-mapped address from the client IP header', async () => {
    mockGetSecurityConfig.mockReturnValue({
      trustedProxies: ['10.0.0.0/8'],
      clientIpHeader: 'cf-connecting-ip',
    });
    const req = createRequest({
      headers: {
        'cf-connecting-ip': '::ffff:198.51.100.7',
        host: 'localhost',
      },
    });
    req.socket = { remoteAddress: '10.0.0.5' } as unknown as Request['socket'];
    req.app = createTrustingApp(['10.0.0.0/8']);
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.connectionInfo.ip).toBe('198.51.100.7');
  });

  test('uses socket remoteAddress when ip is not available', async () => {
    const req = createRequest({
      headers: { host: 'localhost' },
    });
    req.socket = { remoteAddress: '10.0.0.5' } as unknown as Request['socket'];
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.connectionInfo.ip).toBe('10.0.0.5');
  });

  test('derives baseUrl from X-Forwarded-Host / X-Forwarded-Proto behind a proxy', async () => {
    const req = createRequest({
      headers: {
        // The internal container values seen behind the reverse proxy.
        host: '10.1.118.6:3000',
        'x-forwarded-host': 'tenant-sandbox-3cus3.sandbox.modelence.app',
        'x-forwarded-proto': 'https',
      },
      // Express resolves `protocol` from X-Forwarded-Proto for a trusted proxy.
      protocol: 'https',
    });
    req.socket = { remoteAddress: '10.0.0.5' } as unknown as Request['socket'];
    req.app = createTrustingApp(['10.0.0.0/8']);
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.connectionInfo.baseUrl).toBe('https://tenant-sandbox-3cus3.sandbox.modelence.app');
  });

  test('uses the first value of a comma-separated X-Forwarded-Host', async () => {
    const req = createRequest({
      headers: {
        host: '10.1.118.6:3000',
        'x-forwarded-host': 'public.example.com, internal.example.com',
        'x-forwarded-proto': 'https, http',
      },
      // Express already takes the left-most X-Forwarded-Proto value itself.
      protocol: 'https',
    });
    req.socket = { remoteAddress: '10.0.0.5' } as unknown as Request['socket'];
    req.app = createTrustingApp(['10.0.0.0/8']);
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.connectionInfo.baseUrl).toBe('https://public.example.com');
  });

  test('ignores X-Forwarded-Host from a peer that is not a trusted proxy', async () => {
    const req = createRequest({
      headers: {
        host: 'app.example.com',
        // A direct caller can send this to poison links built from baseUrl.
        'x-forwarded-host': 'attacker.example',
      },
      protocol: 'http',
    });
    req.socket = { remoteAddress: '203.0.113.9' } as unknown as Request['socket'];
    req.app = createTrustingApp(['10.0.0.0/8']);
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.connectionInfo.baseUrl).toBe('http://app.example.com');
  });

  test('ignores X-Forwarded-Host when the peer address is unknown', async () => {
    const req = createRequest({
      headers: { host: 'app.example.com', 'x-forwarded-host': 'attacker.example' },
      protocol: 'http',
    });
    req.app = createTrustingApp(['10.0.0.0/8']);
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.connectionInfo.baseUrl).toBe('http://app.example.com');
  });

  test('ignores X-Forwarded-Proto that Express did not trust', async () => {
    const req = createRequest({
      headers: {
        host: 'app.example.com',
        // A direct caller can send this, but Express leaves `protocol` alone
        // when the peer is not a trusted proxy.
        'x-forwarded-proto': 'https',
      },
      protocol: 'http',
    });
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.connectionInfo.baseUrl).toBe('http://app.example.com');
  });

  test('falls back to direct host and protocol without forwarded headers', async () => {
    const req = createRequest({
      headers: { host: 'localhost:3000' },
      protocol: 'http',
    });
    mockGetMongodbUri.mockReturnValue('');

    const ctx = await getCallContext(req, {} as Response);

    expect(ctx.connectionInfo.baseUrl).toBe('http://localhost:3000');
  });
});

describe('app/server startServer', () => {
  let mockApp: MockExpressApp;
  let mockHttpServer: MockHttpServer;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    vi.clearAllMocks();
    originalEnv = { ...process.env };

    mockApp = {
      set: vi.fn(),
      use: vi.fn(),
      post: vi.fn(),
      get: vi.fn(),
      put: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
      all: vi.fn(),
    };

    // Set the app that will be returned by express()
    mockExpressApp = mockApp;

    mockHttpServer = {
      listen: vi.fn(((_port: unknown, callback?: () => void) => {
        if (callback) callback();
        return mockHttpServer;
      }) as Mock),
    };

    mockExpressJson.mockReturnValue('json-middleware');
    mockExpressUrlencoded.mockReturnValue('urlencoded-middleware');
    mockCookieParser.mockReturnValue('cookie-parser-middleware');
    mockGoogleAuthRouter.mockReturnValue('google-router');
    mockGithubAuthRouter.mockReturnValue('github-router');
    mockHttpCreateServer.mockReturnValue(mockHttpServer);
    mockGetSecurityConfig.mockReturnValue({});
    mockGetWebsocketConfig.mockReturnValue(null);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  test('prints process errors even when the log level is unrecognized', async () => {
    const processOnSpy = vi.spyOn(process, 'on');
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const consoleTraceSpy = vi.spyOn(console, 'trace').mockImplementation(() => {});
    let rejectionListener: ((...args: unknown[]) => void) | undefined;
    let exceptionListener: ((...args: unknown[]) => void) | undefined;

    try {
      await startServer(createMockServer(), { combinedModules: [], channels: [] });
      rejectionListener = processOnSpy.mock.calls.find(
        ([event]) => event === 'unhandledRejection'
      )?.[1];
      exceptionListener = processOnSpy.mock.calls.find(
        ([event]) => event === 'uncaughtException'
      )?.[1];
      expect(rejectionListener).toBeDefined();
      expect(exceptionListener).toBeDefined();

      const error = new Error('process failure');
      const promise = Promise.resolve();
      for (const level of ['warn', 'none', 'ERROR']) {
        process.env.MODELENCE_LOG_LEVEL = level;
        consoleErrorSpy.mockClear();
        consoleTraceSpy.mockClear();

        // Call the registered handlers directly without emitting real process errors.
        rejectionListener!(error, promise);
        exceptionListener!(error, 'uncaughtException');

        expect(consoleErrorSpy).toHaveBeenCalledWith('Unhandled Promise Rejection:', {
          error,
          promise,
        });
        expect(consoleErrorSpy).toHaveBeenCalledWith('Uncaught Exception:', { error });
        expect(consoleTraceSpy).toHaveBeenCalledWith('Full application stack:');
      }
      expect(mockLogError).not.toHaveBeenCalled();
    } finally {
      processOnSpy.mockRestore();
      consoleErrorSpy.mockRestore();
      consoleTraceSpy.mockRestore();
    }
  });

  test('sets default security headers (self-only framing)', async () => {
    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    const middleware = findSecurityMiddleware(mockApp);
    expect(middleware).toBeDefined();

    const mockRes = { setHeader: vi.fn() };
    middleware!({}, mockRes, () => {});

    expect(mockRes.setHeader).toHaveBeenCalledWith(
      'Content-Security-Policy',
      "frame-ancestors 'self'"
    );
    expect(mockRes.setHeader).toHaveBeenCalledWith('X-Frame-Options', 'SAMEORIGIN');
    expect(mockRes.setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
    expect(mockRes.setHeader).toHaveBeenCalledWith(
      'Referrer-Policy',
      'strict-origin-when-cross-origin'
    );
    expect(mockRes.setHeader).not.toHaveBeenCalledWith(
      'Strict-Transport-Security',
      expect.anything()
    );
  });

  test('trusts loopback, linklocal, and uniquelocal proxies by default', async () => {
    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    expect(mockApp.set).toHaveBeenCalledWith('trust proxy', [
      'loopback',
      'linklocal',
      'uniquelocal',
    ]);
  });

  test('configures only the explicitly trusted proxy addresses', async () => {
    mockGetSecurityConfig.mockReturnValue({
      trustedProxies: ['loopback', '10.0.0.0/8'],
    });
    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    expect(mockApp.set).toHaveBeenCalledWith('trust proxy', ['loopback', '10.0.0.0/8']);
  });

  test('configures trusted proxies from MODELENCE_TRUSTED_PROXIES', async () => {
    process.env.MODELENCE_TRUSTED_PROXIES = 'loopback,linklocal,uniquelocal';
    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    expect(mockApp.set).toHaveBeenCalledWith('trust proxy', [
      'loopback',
      'linklocal',
      'uniquelocal',
    ]);
  });

  test('MODELENCE_TRUSTED_PROXIES adds to the application security config', async () => {
    process.env.MODELENCE_TRUSTED_PROXIES = '10.0.0.0/8';
    mockGetSecurityConfig.mockReturnValue({
      trustedProxies: ['loopback'],
    });
    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    expect(mockApp.set).toHaveBeenCalledWith('trust proxy', ['10.0.0.0/8', 'loopback']);
  });

  test('trims whitespace around MODELENCE_TRUSTED_PROXIES entries', async () => {
    process.env.MODELENCE_TRUSTED_PROXIES = ' loopback , 10.0.0.0/8 ';
    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    expect(mockApp.set).toHaveBeenCalledWith('trust proxy', ['loopback', '10.0.0.0/8']);
  });

  test('falls back to the security config when MODELENCE_TRUSTED_PROXIES is blank', async () => {
    process.env.MODELENCE_TRUSTED_PROXIES = '   ';
    mockGetSecurityConfig.mockReturnValue({
      trustedProxies: ['loopback'],
    });
    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    expect(mockApp.set).toHaveBeenCalledWith('trust proxy', ['loopback']);
  });

  test('does not warn at startup in production when clientIpHeader and trustedProxies are unset', async () => {
    process.env.NODE_ENV = 'production';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mockServer = createMockServer();

    try {
      await startServer(mockServer, {
        combinedModules: [],
        channels: [],
      });

      expect(mockApp.set).toHaveBeenCalledWith('trust proxy', [
        'loopback',
        'linklocal',
        'uniquelocal',
      ]);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('warns at startup when clientIpHeader is configured without trusted proxies', async () => {
    mockGetSecurityConfig.mockReturnValue({
      clientIpHeader: 'cf-connecting-ip',
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mockServer = createMockServer();

    try {
      await startServer(mockServer, {
        combinedModules: [],
        channels: [],
      });

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('cf-connecting-ip'));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('MODELENCE_TRUSTED_PROXIES'));
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('does not warn at startup when trustedProxies is configured in production', async () => {
    process.env.NODE_ENV = 'production';
    mockGetSecurityConfig.mockReturnValue({
      trustedProxies: ['loopback'],
      clientIpHeader: 'cf-connecting-ip',
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mockServer = createMockServer();

    try {
      await startServer(mockServer, {
        combinedModules: [],
        channels: [],
      });

      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('sets custom frame-ancestors and omits X-Frame-Options', async () => {
    mockGetSecurityConfig.mockReturnValue({
      frameAncestors: ['https://modelence.com', 'https://example.com'],
    });

    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    const middleware = findSecurityMiddleware(mockApp);
    expect(middleware).toBeDefined();

    const mockRes = { setHeader: vi.fn() };
    middleware!({}, mockRes, () => {});

    expect(mockRes.setHeader).toHaveBeenCalledWith(
      'Content-Security-Policy',
      "frame-ancestors 'self' https://modelence.com https://example.com"
    );
    expect(mockRes.setHeader).not.toHaveBeenCalledWith('X-Frame-Options', expect.anything());
  });

  test('sets script-src, HSTS, Referrer-Policy and nosniff from the security config', async () => {
    process.env.NODE_ENV = 'production';
    mockGetSecurityConfig.mockReturnValue({
      scriptSrc: ['https://js.stripe.com'],
      hsts: { maxAge: 63072000, includeSubDomains: true },
      referrerPolicy: 'no-referrer',
    });

    await startServer(createMockServer(), {
      combinedModules: [],
      channels: [],
    });

    const mockRes = { setHeader: vi.fn() };
    findSecurityMiddleware(mockApp)!({}, mockRes, () => {});

    expect(mockRes.setHeader).toHaveBeenCalledWith(
      'Content-Security-Policy',
      "frame-ancestors 'self'; script-src 'self' https://js.stripe.com"
    );
    expect(mockRes.setHeader).toHaveBeenCalledWith(
      'Strict-Transport-Security',
      'max-age=63072000; includeSubDomains'
    );
    expect(mockRes.setHeader).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
    expect(mockRes.setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
  });

  test("allows inline scripts outside production so Vite's dev preamble runs", async () => {
    process.env.NODE_ENV = 'development';
    mockGetSecurityConfig.mockReturnValue({ scriptSrc: [] });

    await startServer(createMockServer(), {
      combinedModules: [],
      channels: [],
    });

    const mockRes = { setHeader: vi.fn() };
    findSecurityMiddleware(mockApp)!({}, mockRes, () => {});

    expect(mockRes.setHeader).toHaveBeenCalledWith(
      'Content-Security-Policy',
      "frame-ancestors 'self'; script-src 'self' 'unsafe-inline'"
    );
  });

  test('does not register CORS headers when allowedOrigins is unset', async () => {
    const mockServer = createMockServer();

    await startServer(mockServer, { combinedModules: [], channels: [] });

    // Nothing may emit Access-Control-Allow-Origin: sandboxes rely on their
    // router's header being the only one, and a duplicate is invalid to browsers.
    // Covers per-route registrations too, not just app.use — CORS is attached to
    // routes now, so scanning only the global stack would miss a leak.
    const everyRegisteredFn = [
      ...mockApp.use.mock.calls,
      ...mockApp.post.mock.calls,
      ...mockApp.get.mock.calls,
    ]
      .flatMap((call) => call.filter((arg: unknown) => typeof arg === 'function'))
      // Error handlers (four parameters) only run when a request failed.
      .filter((fn: { length: number }) => fn.length !== 4);

    for (const fn of everyRegisteredFn) {
      const mockRes = createMockRes();
      (fn as MiddlewareFn)(
        { method: 'POST', headers: { origin: 'http://localhost:8081' }, is: () => false },
        mockRes,
        () => {}
      );
      expect(mockRes.setHeader).not.toHaveBeenCalledWith(
        'Access-Control-Allow-Origin',
        expect.anything()
      );
    }
  });

  test('applies CORS to a module route defined outside /api', async () => {
    mockGetSecurityConfig.mockReturnValue({ allowedOrigins: ['http://localhost:8081'] });
    mockCreateRouteHandler.mockReturnValue(vi.fn() as unknown as ExpressRouteHandler);

    // The documented example mounts a module route at the root, so a path-prefix
    // scope would silently drop CORS from exactly the routes users write.
    const mockModule = new Module('todos', {
      routes: [
        {
          path: '/todos',
          handlers: { get: vi.fn<RouteHandler>(() => ({ status: 200, data: {} })) },
        },
      ],
    });

    const mockServer = createMockServer();
    await startServer(mockServer, { combinedModules: [mockModule], channels: [] });

    const registration = mockApp.get.mock.calls.find(([path]) => path === '/todos');
    expect(registration).toBeDefined();

    const corsArg = registration!.slice(1).find((arg: unknown) => {
      if (typeof arg !== 'function') return false;
      const probe = createMockRes();
      (arg as MiddlewareFn)(
        { method: 'GET', headers: { origin: 'http://localhost:8081' } },
        probe,
        vi.fn()
      );
      return probe.setHeader.mock.calls.some(
        (args: unknown[]) => args[0] === 'Access-Control-Allow-Origin'
      );
    });

    expect(corsArg).toBeDefined();
  });

  test('does not apply CORS to the SSR catch-all', async () => {
    mockGetSecurityConfig.mockReturnValue({ allowedOrigins: ['http://localhost:8081'] });

    const mockServer = createMockServer();
    await startServer(mockServer, { combinedModules: [], channels: [] });

    // An allowlisted origin may call the API but must not be able to read
    // rendered pages with credentials.
    //
    // Replays what Express actually does for `GET /some-ssr-page`: run every
    // globally-mounted middleware in order, then the catch-all. Inspecting the
    // catch-all's own arguments alone would pass even with CORS mounted
    // globally, since the headers would come from an earlier app.use entry.
    const catchAll = mockApp.all.mock.calls.find(([path]) => path === '*');
    expect(catchAll).toBeDefined();

    const globalStack = mockApp.use.mock.calls
      .filter((call) => typeof call[0] === 'function')
      .map((call) => call[0] as MiddlewareFn);
    const catchAllHandlers = catchAll!
      .slice(1)
      .filter((arg: unknown) => typeof arg === 'function') as MiddlewareFn[];

    const mockRes = createMockRes();
    const req = { method: 'GET', headers: { origin: 'http://localhost:8081' } };
    for (const fn of [...globalStack, ...catchAllHandlers]) {
      let advanced = false;
      fn(req, mockRes, () => {
        advanced = true;
      });
      // A middleware that answered the request itself ends the chain.
      if (!advanced) break;
    }

    expect(mockRes.setHeader).not.toHaveBeenCalledWith(
      'Access-Control-Allow-Origin',
      expect.anything()
    );
  });

  test('preflights a module route before it reaches a handler', async () => {
    mockGetSecurityConfig.mockReturnValue({ allowedOrigins: ['http://localhost:8081'] });

    const mockServer = createMockServer();
    await startServer(mockServer, { combinedModules: [], channels: [] });

    // Preflight handling stays global: OPTIONS /todos would otherwise fall
    // through to the SSR catch-all and be answered with HTML.
    const preflight = findCorsPreflightMiddleware(mockApp, 'http://localhost:8081');
    expect(preflight).toBeDefined();

    const next = vi.fn();
    const mockRes = createMockRes();
    preflight!(preflightReq({ origin: 'http://localhost:8081' }), mockRes, next);

    expect(mockRes.sendStatus).toHaveBeenCalledWith(204);
    expect(next).not.toHaveBeenCalled();
  });

  test('passes a plain OPTIONS request through to user-defined routes', async () => {
    mockGetSecurityConfig.mockReturnValue({ allowedOrigins: ['http://localhost:8081'] });

    const mockServer = createMockServer();
    await startServer(mockServer, { combinedModules: [], channels: [] });

    const preflight = findCorsPreflightMiddleware(mockApp, 'http://localhost:8081');
    const mockRes = createMockRes();
    const next = vi.fn();
    // No Access-Control-Request-Method: not a preflight. HttpMethod lets a
    // module register an `options` handler, and this middleware is mounted
    // ahead of it, so swallowing this would make that route unreachable.
    preflight!({ method: 'OPTIONS', headers: { origin: 'http://localhost:8081' } }, mockRes, next);

    expect(next).toHaveBeenCalled();
    expect(mockRes.sendStatus).not.toHaveBeenCalled();
  });

  test('does not reject an originless OPTIONS request', async () => {
    mockGetSecurityConfig.mockReturnValue({ allowedOrigins: ['http://localhost:8081'] });

    const mockServer = createMockServer();
    await startServer(mockServer, { combinedModules: [], channels: [] });

    const preflight = findCorsPreflightMiddleware(mockApp, 'http://localhost:8081');
    const mockRes = createMockRes();
    const next = vi.fn();
    // Non-browser clients (curl, health probes, API discovery) send OPTIONS
    // with no Origin. Answering 403 would break them.
    preflight!({ method: 'OPTIONS', headers: {} }, mockRes, next);

    expect(next).toHaveBeenCalled();
    expect(mockRes.sendStatus).not.toHaveBeenCalledWith(403);
  });

  test('preflight middleware ignores non-OPTIONS requests', async () => {
    mockGetSecurityConfig.mockReturnValue({ allowedOrigins: ['http://localhost:8081'] });

    const mockServer = createMockServer();
    await startServer(mockServer, { combinedModules: [], channels: [] });

    const preflight = findCorsPreflightMiddleware(mockApp, 'http://localhost:8081');
    const next = vi.fn();
    const mockRes = createMockRes();
    preflight!({ method: 'POST', headers: { origin: 'http://localhost:8081' } }, mockRes, next);

    // A real response must get its headers from the per-route middleware, or a
    // globally-mounted one would put them back on SSR responses.
    expect(mockRes.setHeader).not.toHaveBeenCalledWith(
      'Access-Control-Allow-Origin',
      expect.anything()
    );
    expect(next).toHaveBeenCalled();
  });

  test('echoes an allowed origin instead of a wildcard', async () => {
    mockGetSecurityConfig.mockReturnValue({ allowedOrigins: ['http://localhost:8081'] });

    const mockServer = createMockServer();
    await startServer(mockServer, { combinedModules: [], channels: [] });

    const middleware = findCorsRouteMiddleware(mockApp, 'http://localhost:8081');
    expect(middleware).toBeDefined();

    const next = vi.fn();
    const mockRes = createMockRes();
    middleware!({ method: 'POST', headers: { origin: 'http://localhost:8081' } }, mockRes, next);

    expect(mockRes.setHeader).toHaveBeenCalledWith(
      'Access-Control-Allow-Origin',
      'http://localhost:8081'
    );
    expect(mockRes.setHeader).toHaveBeenCalledWith('Access-Control-Allow-Credentials', 'true');
    // Every verb RouteDefinition's HttpMethod allows, so custom routes work.
    expect(mockRes.setHeader).toHaveBeenCalledWith(
      'Access-Control-Allow-Methods',
      'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS'
    );
    // Vary: Origin keeps a cache from serving one origin's response to another.
    // res.vary appends, so a Vary set elsewhere in the stack is not clobbered.
    expect(mockRes.vary).toHaveBeenCalledWith('Origin');
    expect(next).toHaveBeenCalled();
  });

  test('exposes X-Modelence-Error-Code to cross-origin clients', async () => {
    mockGetSecurityConfig.mockReturnValue({ allowedOrigins: ['http://localhost:8081'] });

    const mockServer = createMockServer();
    await startServer(mockServer, { combinedModules: [], channels: [] });

    const middleware = findCorsRouteMiddleware(mockApp, 'http://localhost:8081');
    const mockRes = createMockRes();
    middleware!({ method: 'POST', headers: { origin: 'http://localhost:8081' } }, mockRes, vi.fn());

    // Without this the browser hides the header from JS, so MethodError.code
    // comes back undefined and clients cannot branch on the error kind.
    expect(mockRes.setHeader).toHaveBeenCalledWith(
      'Access-Control-Expose-Headers',
      'X-Modelence-Error-Code'
    );
  });

  test('sends no CORS headers for an origin not in the list', async () => {
    mockGetSecurityConfig.mockReturnValue({ allowedOrigins: ['http://localhost:8081'] });

    const mockServer = createMockServer();
    await startServer(mockServer, { combinedModules: [], channels: [] });

    const middleware = findCorsRouteMiddleware(mockApp, 'http://localhost:8081');
    const next = vi.fn();
    const mockRes = createMockRes();
    middleware!({ method: 'POST', headers: { origin: 'http://evil.example' } }, mockRes, next);

    expect(mockRes.setHeader).not.toHaveBeenCalledWith(
      'Access-Control-Allow-Origin',
      expect.anything()
    );
    expect(next).toHaveBeenCalled();
  });

  test('varies on Origin even when the origin is not allowed', async () => {
    mockGetSecurityConfig.mockReturnValue({ allowedOrigins: ['http://localhost:8081'] });

    const mockServer = createMockServer();
    await startServer(mockServer, { combinedModules: [], channels: [] });

    const middleware = findCorsRouteMiddleware(mockApp, 'http://localhost:8081');
    const mockRes = createMockRes();
    middleware!({ method: 'POST', headers: { origin: 'http://evil.example' } }, mockRes, vi.fn());

    // Without Vary here a CDN caches this header-less response as
    // origin-independent and can later serve it to the allowed origin.
    expect(mockRes.vary).toHaveBeenCalledWith('Origin');
  });

  test('varies on Origin when the request carries no Origin header', async () => {
    mockGetSecurityConfig.mockReturnValue({ allowedOrigins: ['http://localhost:8081'] });

    const mockServer = createMockServer();
    await startServer(mockServer, { combinedModules: [], channels: [] });

    const middleware = findCorsRouteMiddleware(mockApp, 'http://localhost:8081');
    const mockRes = createMockRes();
    middleware!({ method: 'POST', headers: {} }, mockRes, vi.fn());

    expect(mockRes.vary).toHaveBeenCalledWith('Origin');
  });

  test('caches a successful preflight with Access-Control-Max-Age', async () => {
    mockGetSecurityConfig.mockReturnValue({ allowedOrigins: ['http://localhost:8081'] });

    const mockServer = createMockServer();
    await startServer(mockServer, { combinedModules: [], channels: [] });

    const middleware = findCorsPreflightMiddleware(mockApp, 'http://localhost:8081');
    const mockRes = createMockRes();
    middleware!(preflightReq({ origin: 'http://localhost:8081' }), mockRes, vi.fn());

    // Every method call is preflighted (Content-Type: application/json), so
    // without this the browser re-preflights and doubles the request count.
    expect(mockRes.setHeader).toHaveBeenCalledWith('Access-Control-Max-Age', '600');
    // Allow-Headers is reflected from the request, so the cached preflight
    // result must key on what was asked for.
    expect(mockRes.vary).toHaveBeenCalledWith('Access-Control-Request-Headers');
  });

  test('does not cache a rejected preflight', async () => {
    mockGetSecurityConfig.mockReturnValue({ allowedOrigins: ['http://localhost:8081'] });

    const mockServer = createMockServer();
    await startServer(mockServer, { combinedModules: [], channels: [] });

    const middleware = findCorsPreflightMiddleware(mockApp, 'http://localhost:8081');
    const mockRes = createMockRes();
    middleware!(preflightReq({ origin: 'http://evil.example' }), mockRes, vi.fn());

    expect(mockRes.setHeader).not.toHaveBeenCalledWith('Access-Control-Max-Age', expect.anything());
  });

  test('answers a preflight from an allowed origin without calling next', async () => {
    mockGetSecurityConfig.mockReturnValue({ allowedOrigins: ['http://localhost:8081'] });

    const mockServer = createMockServer();
    await startServer(mockServer, { combinedModules: [], channels: [] });

    const middleware = findCorsPreflightMiddleware(mockApp, 'http://localhost:8081');
    const next = vi.fn();
    const mockRes = createMockRes();
    middleware!(preflightReq({ origin: 'http://localhost:8081' }), mockRes, next);

    expect(mockRes.sendStatus).toHaveBeenCalledWith(204);
    expect(next).not.toHaveBeenCalled();
  });

  test('reflects the headers a preflight asks for', async () => {
    mockGetSecurityConfig.mockReturnValue({ allowedOrigins: ['http://localhost:8081'] });

    const mockServer = createMockServer();
    await startServer(mockServer, { combinedModules: [], channels: [] });

    const middleware = findCorsPreflightMiddleware(mockApp, 'http://localhost:8081');
    const mockRes = createMockRes();
    middleware!(
      preflightReq({
        origin: 'http://localhost:8081',
        'access-control-request-headers': 'content-type, authorization',
      }),
      mockRes,
      vi.fn()
    );

    expect(mockRes.setHeader).toHaveBeenCalledWith(
      'Access-Control-Allow-Headers',
      'content-type, authorization'
    );
  });

  test('rejects a preflight from a disallowed origin', async () => {
    mockGetSecurityConfig.mockReturnValue({ allowedOrigins: ['http://localhost:8081'] });

    const mockServer = createMockServer();
    await startServer(mockServer, { combinedModules: [], channels: [] });

    const middleware = findCorsPreflightMiddleware(mockApp, 'http://localhost:8081');
    const next = vi.fn();
    const mockRes = createMockRes();
    middleware!(preflightReq({ origin: 'http://evil.example' }), mockRes, next);

    expect(mockRes.sendStatus).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test('ignores same-origin requests that carry no Origin header', async () => {
    mockGetSecurityConfig.mockReturnValue({ allowedOrigins: ['http://localhost:8081'] });

    const mockServer = createMockServer();
    await startServer(mockServer, { combinedModules: [], channels: [] });

    const middleware = findCorsRouteMiddleware(mockApp, 'http://localhost:8081');
    const next = vi.fn();
    const mockRes = createMockRes();
    middleware!({ method: 'POST', headers: {} }, mockRes, next);

    expect(mockRes.setHeader).not.toHaveBeenCalledWith(
      'Access-Control-Allow-Origin',
      expect.anything()
    );
    expect(next).toHaveBeenCalled();
  });

  test('initializes express app with middleware', async () => {
    const viteMiddleware = vi.fn() as unknown as ExpressMiddleware;
    const mockServer = {
      ...createMockServer(),
      middlewares: vi.fn(() => [viteMiddleware]),
    };

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    expect(mockApp.use).toHaveBeenCalledWith('json-middleware');
    expect(mockApp.use).toHaveBeenCalledWith('urlencoded-middleware');
    expect(mockApp.use).toHaveBeenCalledWith('cookie-parser-middleware');
    expect(mockExpressJson).toHaveBeenCalledWith({ limit: '16mb' });
    expect(mockExpressUrlencoded).toHaveBeenCalledWith({ extended: true, limit: '16mb' });
  });

  test('registers auth providers', async () => {
    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    expect(mockApp.use).toHaveBeenCalledWith('google-router');
    expect(mockApp.use).toHaveBeenCalledWith('github-router');
  });

  test('registers internal method endpoint', async () => {
    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    // CORS and the forged-request guards sit between the path and the handler:
    // the API surface opts in per-route, rather than being applied globally.
    // The JSON parser comes last, so a refused request is never read, followed
    // by the handler of its own refusals (too large, not JSON).
    expect(mockApp.post).toHaveBeenCalledWith(
      '/api/_internal/method/:methodName(*)',
      expect.any(Function),
      expect.any(Function),
      expect.any(Function),
      'json-middleware',
      expect.any(Function),
      expect.any(Function)
    );
  });

  describe('cookie-authenticated routes reject forged browser requests', () => {
    const guardedRoutes = [
      '/api/_internal/method/:methodName(*)',
      '/api/_internal/auth/set-link-cookie',
      '/api/_internal/auth/issue-link-nonce',
    ];

    // Runs the route's middleware the way Express would, stopping at the first
    // one that answers instead of calling next(). Returns whether the final
    // handler was reached.
    async function runRoute(
      path: string,
      req: Record<string, unknown>,
      res: ReturnType<typeof createMockRes>
    ) {
      const call = mockApp.post.mock.calls.find(([p]) => p === path);
      if (!call) throw new Error(`${path} not registered`);
      // Express skips error handlers (four parameters) while nothing has failed.
      const middlewares = (call.slice(1, -1) as MiddlewareFn[]).filter(
        (middleware) => middleware.length !== 4
      );
      for (const middleware of middlewares) {
        let proceeded = false;
        await middleware(req, res, () => {
          proceeded = true;
        });
        if (!proceeded) return false;
      }
      return true;
    }

    function postReq(headers: Record<string, string>, contentType: string | null) {
      return {
        method: 'POST',
        headers,
        is: (type: string) => (contentType === type ? type : false),
      };
    }

    // A pass-through JSON parser that remembers its limit, so a test can tell
    // whether a route read the body and with which limit.
    type TaggedParser = MiddlewareFn & { limit?: string | number };
    function taggedParser(options?: { limit?: string | number }): TaggedParser {
      const parser = vi.fn((_req: unknown, _res: unknown, next: () => void) => next()) as unknown;
      return Object.assign(parser as MiddlewareFn, { limit: options?.limit });
    }

    function routeParser(path: string): TaggedParser | undefined {
      const call = mockApp.post.mock.calls.find(([p]) => p === path);
      return call?.find(
        (entry: unknown): entry is TaggedParser =>
          typeof entry === 'function' && 'limit' in entry && entry.limit !== undefined
      );
    }

    beforeEach(async () => {
      mockExpressJson.mockImplementation(taggedParser);
      await startServer(createMockServer(), { combinedModules: [], channels: [] });
    });

    test.each(guardedRoutes)('%s rejects a form-encoded body with 415', async (path) => {
      const res = createMockRes();
      const reached = await runRoute(
        path,
        postReq({ 'sec-fetch-site': 'same-origin' }, 'application/x-www-form-urlencoded'),
        res
      );

      expect(reached).toBe(false);
      expect(res.status).toHaveBeenCalledWith(415);
    });

    test.each(guardedRoutes)('%s rejects a same-site sibling origin with 403', async (path) => {
      const res = createMockRes();
      const reached = await runRoute(
        path,
        postReq(
          { origin: 'https://attacker.example.com', 'sec-fetch-site': 'same-site' },
          'application/json'
        ),
        res
      );

      expect(reached).toBe(false);
      expect(res.status).toHaveBeenCalledWith(403);
    });

    test.each(guardedRoutes)('%s lets a same-origin JSON call through', async (path) => {
      const res = createMockRes();
      const reached = await runRoute(
        path,
        postReq({ 'sec-fetch-site': 'same-origin' }, 'application/json'),
        res
      );

      expect(reached).toBe(true);
      expect(res.status).not.toHaveBeenCalled();
    });

    test.each(guardedRoutes)('%s answers 415 before reading the body', async (path) => {
      const res = createMockRes();
      await runRoute(
        path,
        postReq({ 'sec-fetch-site': 'same-origin' }, 'application/x-www-form-urlencoded'),
        res
      );

      expect(res.status).toHaveBeenCalledWith(415);
      expect(routeParser(path)).toBeDefined();
      expect(routeParser(path)).not.toHaveBeenCalled();
    });

    test.each(guardedRoutes)('%s is registered before the global body parsers', (path) => {
      // Express runs middleware in registration order: a global parser added
      // first would read the whole body before the route could refuse it.
      const routeIndex = mockApp.post.mock.calls.findIndex(([p]) => p === path);
      const routeOrder = mockApp.post.mock.invocationCallOrder[routeIndex];
      const globalParserOrders = mockApp.use.mock.calls
        .map((args, i) => ({ args, order: mockApp.use.mock.invocationCallOrder[i] }))
        .filter(
          ({ args }) =>
            args.length === 1 && args[0] === mockExpressUrlencoded.mock.results[0]?.value
        )
        .map(({ order }) => order);

      expect(globalParserOrders.length).toBeGreaterThan(0);
      for (const order of globalParserOrders) {
        expect(routeOrder).toBeLessThan(order);
      }
    });

    test('reads a method call with a 16mb limit by default', () => {
      expect(routeParser('/api/_internal/method/:methodName(*)')?.limit).toBe('16mb');
    });

    test('reads a method call with security.methodBodyLimit when set', async () => {
      vi.clearAllMocks();
      mockExpressJson.mockImplementation(taggedParser);
      mockGetSecurityConfig.mockReturnValue({ methodBodyLimit: '256kb' });

      await startServer(createMockServer(), { combinedModules: [], channels: [] });

      expect(routeParser('/api/_internal/method/:methodName(*)')?.limit).toBe('256kb');
    });
  });

  test('calls server init before adding middlewares', async () => {
    const callOrder: string[] = [];
    const testMiddleware = vi.fn() as unknown as ExpressMiddleware;
    const mockServer = {
      ...createMockServer(),
      middlewares: vi.fn(() => {
        callOrder.push('middlewares');
        return [testMiddleware];
      }),
    };
    mockServer.init.mockImplementation(async () => {
      callOrder.push('init');
    });

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    expect(callOrder).toEqual(['init', 'middlewares']);
  });

  test('registers catch-all route handler', async () => {
    const mockHandler = vi.fn<AppServer['handler']>();
    const mockServer = createMockServer();
    mockServer.handler = mockHandler;

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    expect(mockApp.all).toHaveBeenCalledWith('*', expect.any(Function));
  });

  test('creates HTTP server and starts listening', async () => {
    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    expect(mockHttpCreateServer).toHaveBeenCalledWith(mockApp);
    expect(mockHttpServer.listen).toHaveBeenCalled();
  });

  test('uses MODELENCE_PORT environment variable', async () => {
    process.env.MODELENCE_PORT = '4000';
    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    expect(mockHttpServer.listen).toHaveBeenCalledWith('4000', expect.any(Function));
  });

  test('uses PORT environment variable as fallback', async () => {
    process.env.PORT = '5000';
    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    expect(mockHttpServer.listen).toHaveBeenCalledWith('5000', expect.any(Function));
  });

  test('defaults to port 3000', async () => {
    delete process.env.MODELENCE_PORT;
    delete process.env.PORT;
    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    expect(mockHttpServer.listen).toHaveBeenCalledWith(3000, expect.any(Function));
  });

  test('initializes websocket provider when configured', async () => {
    const mockWebsocketProvider = {
      init: vi.fn(),
      broadcast: vi.fn(),
    };
    mockGetWebsocketConfig.mockReturnValue({ provider: mockWebsocketProvider });

    const mockServer = createMockServer();
    const channels = [new ServerChannel('test-channel')];

    await startServer(mockServer, {
      combinedModules: [],
      channels,
    });

    expect(mockWebsocketProvider.init).toHaveBeenCalledWith({
      httpServer: mockHttpServer,
      channels,
    });
  });

  test('awaits websocket provider init before listening and surfaces init errors', async () => {
    let resolveInit!: () => void;
    const initPromise = new Promise<void>((resolve) => {
      resolveInit = resolve;
    });
    const mockWebsocketProvider = {
      init: vi.fn(() => initPromise),
      broadcast: vi.fn(),
    };
    mockGetWebsocketConfig.mockReturnValue({ provider: mockWebsocketProvider });

    const mockServer = createMockServer();
    const startPromise = startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    await vi.waitFor(() => expect(mockWebsocketProvider.init).toHaveBeenCalledTimes(1));
    expect(mockHttpServer.listen).not.toHaveBeenCalled();

    resolveInit();
    await startPromise;
    expect(mockHttpServer.listen).toHaveBeenCalledTimes(1);

    mockHttpServer.listen.mockClear();
    const initError = new Error('websocket init boom');
    mockWebsocketProvider.init.mockRejectedValueOnce(initError);

    await expect(
      startServer(mockServer, {
        combinedModules: [],
        channels: [],
      })
    ).rejects.toThrow('websocket init boom');
    expect(mockHttpServer.listen).not.toHaveBeenCalled();
  });

  test('skips websocket initialization when not configured', async () => {
    mockGetWebsocketConfig.mockReturnValue(null);

    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    // Should complete without error
    expect(mockHttpServer.listen).toHaveBeenCalled();
  });

  test('registers module routes', async () => {
    const mockRouteHandler = vi.fn() as unknown as ExpressRouteHandler;
    mockCreateRouteHandler.mockReturnValue(mockRouteHandler);

    const mockModule = new Module('testModule', {
      routes: [
        {
          path: '/api/test',
          handlers: {
            get: vi.fn<RouteHandler>(() => ({ status: 200, data: {} })),
            post: vi.fn<RouteHandler>(() => ({ status: 200, data: {} })),
          },
        },
      ],
    });

    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [mockModule],
      channels: [],
    });

    expect(mockCreateRouteHandler).toHaveBeenCalledWith(
      'get',
      '/api/test',
      expect.any(Function),
      undefined
    );
    expect(mockCreateRouteHandler).toHaveBeenCalledWith(
      'post',
      '/api/test',
      expect.any(Function),
      undefined
    );
    // Routes now include body parser middleware
    expect(mockApp.get).toHaveBeenCalledWith(
      '/api/test',
      expect.any(Function),
      'json-middleware',
      'urlencoded-middleware',
      mockRouteHandler
    );
    expect(mockApp.post).toHaveBeenCalledWith(
      '/api/test',
      expect.any(Function),
      'json-middleware',
      'urlencoded-middleware',
      mockRouteHandler
    );
  });

  test('passes route auth options to createRouteHandler', async () => {
    mockCreateRouteHandler.mockReturnValue(vi.fn() as unknown as ExpressRouteHandler);

    const mockModule = new Module('testModule', {
      routes: [
        {
          path: '/api/cookie-auth',
          handlers: {
            get: vi.fn<RouteHandler>(() => ({ status: 200, data: {} })),
          },
          auth: { cookie: true },
        },
      ],
    });

    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [mockModule],
      channels: [],
    });

    expect(mockCreateRouteHandler).toHaveBeenCalledWith(
      'get',
      '/api/cookie-auth',
      expect.any(Function),
      {
        cookie: true,
      }
    );
  });

  test('handles multiple modules with routes', async () => {
    mockCreateRouteHandler.mockReturnValue(vi.fn() as unknown as ExpressRouteHandler);

    const modules = [
      new Module('module1', {
        routes: [
          {
            path: '/api/foo',
            handlers: { get: vi.fn<RouteHandler>(() => ({ status: 200, data: {} })) },
          },
        ],
      }),
      new Module('module2', {
        routes: [
          {
            path: '/api/bar',
            handlers: { post: vi.fn<RouteHandler>(() => ({ status: 200, data: {} })) },
          },
        ],
      }),
    ];

    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: modules,
      channels: [],
    });

    // Routes now include body parser middleware
    expect(mockApp.get).toHaveBeenCalledWith(
      '/api/foo',
      expect.any(Function),
      'json-middleware',
      'urlencoded-middleware',
      expect.any(Function)
    );
    expect(mockApp.post).toHaveBeenCalledWith(
      '/api/bar',
      expect.any(Function),
      'json-middleware',
      'urlencoded-middleware',
      expect.any(Function)
    );
  });

  test('logs application startup', async () => {
    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    expect(mockLogInfo).toHaveBeenCalledWith('Application started', { source: 'app' });
  });
});

describe('app/server method endpoint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSecurityConfig.mockReturnValue({});
    mockGetWebsocketConfig.mockReturnValue(null);

    mockExpressJson.mockReturnValue('json-middleware');
    mockExpressUrlencoded.mockReturnValue('urlencoded-middleware');
    mockCookieParser.mockReturnValue('cookie-parser-middleware');
    mockGoogleAuthRouter.mockReturnValue('google-router');
    mockGithubAuthRouter.mockReturnValue('github-router');
    mockHttpCreateServer.mockReturnValue({
      listen: vi.fn((_port: unknown, callback?: () => void) => {
        if (callback) callback();
      }),
    });
  });

  test('returns 401 when authentication fails before the method runs', async () => {
    const mockApp = createExpressAppMock();
    mockExpressApp = mockApp;
    await startServer(createMockServer(), { combinedModules: [], channels: [] });
    const { AuthError } = await import('../error');
    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    mockAuthenticate.mockRejectedValueOnce(new AuthError('Session expired'));
    const req = createRequest({
      params: { methodName: '_system.session.init' },
      headers: { host: 'localhost' },
    });
    const res = createResponse();

    await getRegisteredMethodHandler(mockApp)(req, res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.send).toHaveBeenCalledWith('Session expired');
    expect(mockRunMethod).not.toHaveBeenCalled();
    expect(mockLogError).not.toHaveBeenCalled();
  });

  test('handles successful method call', async () => {
    const mockApp = createExpressAppMock();
    mockExpressApp = mockApp;

    mockRunMethod.mockResolvedValue({ result: 'success' });
    mockGetResponseTypeMap.mockReturnValue({ result: 'string' });

    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    // Get the method handler that was registered
    const methodHandler = getRegisteredMethodHandler(mockApp);

    expect(methodHandler).toBeDefined();

    const req = createRequest({
      params: { methodName: 'testMethod' },
      body: { args: { foo: 'bar' } },
      headers: { host: 'localhost' },
    });
    const res = createResponse();

    mockGetMongodbUri.mockReturnValue('');

    await methodHandler(req, res);

    expect(mockRunMethod).toHaveBeenCalledWith('testMethod', { foo: 'bar' }, expect.any(Object));
    expect(res.json).toHaveBeenCalledWith({
      data: { result: 'success' },
      typeMap: { result: 'string' },
    });
  });

  test('handles ModelenceError with custom status', async () => {
    const mockApp = createExpressAppMock();
    mockExpressApp = mockApp;

    const { AuthError } = await import('../error');
    mockRunMethod.mockRejectedValue(new AuthError('Unauthorized'));

    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    const methodHandler = getRegisteredMethodHandler(mockApp);

    const req = createRequest({
      params: { methodName: 'testMethod' },
      body: { args: {} },
      headers: { host: 'localhost' },
    });
    const res = createResponse();

    mockGetMongodbUri.mockReturnValue('');

    await methodHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.send).toHaveBeenCalledWith('Unauthorized');
    expect(res.setHeader).not.toHaveBeenCalledWith('X-Modelence-Error-Code', expect.anything());
  });

  test('sets X-Modelence-Error-Code header when error carries a code', async () => {
    const mockApp = createExpressAppMock();
    mockExpressApp = mockApp;

    const { AuthError } = await import('../error');
    mockRunMethod.mockRejectedValue(new AuthError('Unverified', 'EMAIL_NOT_VERIFIED'));

    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    const methodHandler = getRegisteredMethodHandler(mockApp);

    const req = createRequest({
      params: { methodName: 'testMethod' },
      body: { args: {} },
      headers: { host: 'localhost' },
    });
    const res = createResponse();

    mockGetMongodbUri.mockReturnValue('');

    await methodHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.send).toHaveBeenCalledWith('Unverified');
    expect(res.setHeader).toHaveBeenCalledWith('X-Modelence-Error-Code', 'EMAIL_NOT_VERIFIED');
  });

  const callMethodRejectingWith = async (error: unknown) => {
    const mockApp = createExpressAppMock();
    mockExpressApp = mockApp;

    mockRunMethod.mockRejectedValue(error);

    await startServer(createMockServer(), {
      combinedModules: [],
      channels: [],
    });

    const methodHandler = getRegisteredMethodHandler(mockApp);

    const req = createRequest({
      params: { methodName: 'testMethod' },
      body: { args: {} },
      headers: { host: 'localhost' },
    });
    const res = createResponse();

    mockGetMongodbUri.mockReturnValue('');

    await methodHandler(req, res);
    return res;
  };

  const catchError = (fn: () => unknown): unknown => {
    try {
      fn();
    } catch (error) {
      return error;
    }
    throw new Error('Expected function to throw');
  };

  test('handles zod 3 errors with validation messages', async () => {
    const { z } = await import('zod/v3');
    const schema = z
      .object({ email: z.string().email(), age: z.number().positive() })
      .refine(() => false, { message: 'Form invalid' });
    const zodError = catchError(() => schema.parse({ email: 'nope', age: -1 }));

    const res = await callMethodRejectingWith(zodError);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.send).toHaveBeenCalledWith(
      'email: Invalid email; age: Number must be greater than 0; Form invalid'
    );
  });

  test('handles zod 4 errors as validation errors', async () => {
    const { z } = await import('zod/v4');
    const schema = z.object({ email: z.email(), tags: z.array(z.string()) });
    const zodError = catchError(() => schema.parse({ email: 'nope', tags: [1] }));

    const res = await callMethodRejectingWith(zodError);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.send).toHaveBeenCalledWith(
      'email: Invalid email address; tags: Invalid input: expected string, received number'
    );
  });

  test('handles zod 4 mini errors as validation errors', async () => {
    const z = await import('zod/v4-mini');
    const schema = z.object({ name: z.string() });
    const zodError = catchError(() => schema.parse({ name: 42 }));

    const res = await callMethodRejectingWith(zodError);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.send).toHaveBeenCalledWith('name: Invalid input: expected string, received number');
  });

  test('reports root-level zod issues without a field prefix', async () => {
    const { z } = await import('zod/v4');
    const zodError = catchError(() => z.string().parse(5));

    const res = await callMethodRejectingWith(zodError);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.send).toHaveBeenCalledWith('Invalid input: expected string, received number');
  });

  test('handles a thrown zod 4 safeParseAsync error as a validation error', async () => {
    const { z } = await import('zod/v4');
    const result = await z.object({ name: z.string() }).safeParseAsync({ name: 42 });

    const res = await callMethodRejectingWith(result.error);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.send).toHaveBeenCalledWith('name: Invalid input: expected string, received number');
  });

  test('handles a manually constructed zod 4 error that does not extend Error', async () => {
    const { z } = await import('zod/v4');
    const zodError = new z.ZodError([
      { code: 'custom', path: ['name'], message: 'Name is taken', input: 'bob' },
    ]);
    expect(zodError).not.toBeInstanceOf(Error);

    const res = await callMethodRejectingWith(zodError);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.send).toHaveBeenCalledWith('name: Name is taken');
  });

  test('does not treat an unrelated error with an issues array as a validation error', async () => {
    const error = Object.assign(new Error('Upstream failed'), { issues: [] });

    const res = await callMethodRejectingWith(error);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.send).toHaveBeenCalledWith('Upstream failed');
  });

  test('handles generic error with 500 status', async () => {
    const mockApp = createExpressAppMock();
    mockExpressApp = mockApp;

    const error = new Error('Something went wrong');
    mockRunMethod.mockRejectedValue(error);

    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    const methodHandler = getRegisteredMethodHandler(mockApp);

    const req = createRequest({
      params: { methodName: 'testMethod' },
      body: { args: {} },
      headers: { host: 'localhost' },
    });
    const res = createResponse();

    mockGetMongodbUri.mockReturnValue('');

    await methodHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.send).toHaveBeenCalledWith('Something went wrong');
    expect(mockLogError).toHaveBeenCalledWith('Error calling method:', {
      error,
      methodName: 'testMethod',
    });
  });

  test('handles non-Error thrown values', async () => {
    const mockApp = createExpressAppMock();
    mockExpressApp = mockApp;

    mockRunMethod.mockRejectedValue('String error');

    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    const methodHandler = getRegisteredMethodHandler(mockApp);

    const req = createRequest({
      params: { methodName: 'testMethod' },
      body: { args: {} },
      headers: { host: 'localhost' },
    });
    const res = createResponse();

    mockGetMongodbUri.mockReturnValue('');

    await methodHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.send).toHaveBeenCalledWith('String error');
  });
});

describe('app/server set-link-cookie endpoint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSecurityConfig.mockReturnValue({});
    mockGetWebsocketConfig.mockReturnValue(null);

    mockExpressJson.mockReturnValue('json-middleware');
    mockExpressUrlencoded.mockReturnValue('urlencoded-middleware');
    mockCookieParser.mockReturnValue('cookie-parser-middleware');
    mockGoogleAuthRouter.mockReturnValue('google-router');
    mockGithubAuthRouter.mockReturnValue('github-router');
    mockHttpCreateServer.mockReturnValue({
      listen: vi.fn((_port: unknown, callback?: () => void) => {
        if (callback) callback();
      }),
    });
  });

  test.each(['/api/_internal/auth/set-link-cookie', '/api/_internal/auth/issue-link-nonce'])(
    '%s handles errors raised while acquiring the session',
    async (path) => {
      const mockApp = createExpressAppMock();
      mockExpressApp = mockApp;
      await startServer(createMockServer(), { combinedModules: [], channels: [] });
      const { AuthError } = await import('../error');
      mockGetMongodbUri.mockReturnValue('mongodb://localhost');
      const registration = mockApp.post.mock.calls.find(
        ([registeredPath]) => registeredPath === path
      )!;
      const handler = registration[registration.length - 1] as RequestHandler;
      const req = createRequest({ headers: { host: 'localhost' } });
      const res = createResponse();
      const next = vi.fn();

      mockAuthenticate.mockRejectedValueOnce(new AuthError('Session expired'));
      await handler(req, res, next);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.send).toHaveBeenCalledWith('Session expired');
      expect(res.cookie).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();

      const unexpectedError = new Error('Database unavailable');
      const errorResponse = createResponse();
      mockAuthenticate.mockRejectedValueOnce(unexpectedError);
      await handler(req, errorResponse, next);
      expect(next).toHaveBeenCalledWith(unexpectedError);
      expect(errorResponse.status).not.toHaveBeenCalled();
    }
  );

  test('returns 401 when user is not authenticated', async () => {
    const mockApp = createExpressAppMock();
    mockExpressApp = mockApp;

    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    const handler = getRegisteredSetLinkCookieHandler(mockApp);

    const req = createRequest({
      body: { authToken: 'some-token' },
      headers: { host: 'localhost' },
    });
    const res = createResponse();

    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    mockAuthenticate.mockResolvedValue({
      session: { authToken: 'some-token', userId: null },
      user: null,
      roles: [],
    } as never);

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ error: 'Not authenticated' });
    expect(res.cookie).not.toHaveBeenCalled();
  });

  test('sets httpOnly oauthLinkToken cookie when authenticated', async () => {
    const mockApp = createExpressAppMock();
    mockExpressApp = mockApp;

    const mockServer = createMockServer();

    await startServer(mockServer, {
      combinedModules: [],
      channels: [],
    });

    const handler = getRegisteredSetLinkCookieHandler(mockApp);

    const userId = new ObjectId();
    const req = createRequest({
      body: { authToken: 'session-token' },
      headers: { host: 'localhost' },
    });
    const res = createResponse();

    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    mockAuthenticate.mockResolvedValue({
      session: { authToken: 'session-token', expiresAt: new Date(), userId },
      user: { id: userId.toString(), handle: 'testuser', roles: [] },
      roles: ['user'],
    } as never);

    await handler(req, res);

    expect(res.cookie).toHaveBeenCalledWith('oauthLinkToken', 'session-token', {
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      path: '/api/_internal/auth/',
      maxAge: 10 * 60 * 1000,
    });
    expect(res.json).toHaveBeenCalledWith({ ok: true });
  });
});
