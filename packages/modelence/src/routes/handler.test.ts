import { beforeEach, describe, expect, test, vi } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Context } from '../methods/types';

const mockAuthenticate = vi.fn();
const mockGetMongodbUri = vi.fn();
const mockCaptureError = vi.fn();
const mockLogError = vi.fn();
const mockLogDebug = vi.fn();

vi.doMock('../auth', () => ({
  authenticate: mockAuthenticate,
}));

vi.doMock('../db/client', () => ({
  getMongodbUri: mockGetMongodbUri,
  getClient: vi.fn(),
  connect: vi.fn(),
}));

vi.doMock('../telemetry', () => ({
  captureError: mockCaptureError,
  logError: mockLogError,
  logDebug: mockLogDebug,
}));

const { ModelenceError, ValidationError } = await import('../error');

class UpstreamError extends ModelenceError {
  status = 503;
}
const { setSecurityConfig } = await import('../app/securityConfig');
const { createRouteHandler } = await import('./handler');

describe('routes/handler', () => {
  const createRequest = (overrides?: Partial<Request>): Request =>
    ({
      method: 'GET',
      headers: {},
      query: {},
      body: {},
      params: {},
      cookies: {},
      path: '/test',
      ...overrides,
    }) as unknown as Request;

  const createResponse = (): Response => {
    const response = {
      status: vi.fn<(code: number) => Response>().mockReturnThis(),
      send: vi.fn<(body?: unknown) => Response>().mockReturnThis(),
      redirect: vi.fn(),
      setHeader: vi
        .fn<(name: string, value: string | number | readonly string[]) => Response>()
        .mockReturnThis(),
    } satisfies Partial<Response>;

    return response as unknown as Response;
  };

  const baseReq = createRequest();
  let res: Response;
  let next: NextFunction;

  beforeEach(() => {
    vi.clearAllMocks();
    setSecurityConfig({ allowedOrigins: [] });
    mockAuthenticate.mockResolvedValue({ session: null, user: null } as never);
    mockGetMongodbUri.mockReturnValue(undefined);
    res = createResponse();
    next = vi.fn() as NextFunction;
  });

  test('executes handler with authenticated context', async () => {
    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    mockAuthenticate.mockResolvedValue({
      session: { authToken: 'token', expiresAt: new Date(), userId: null },
      user: { id: '1', handle: 'testuser', roles: [], hasRole: vi.fn(), requireRole: vi.fn() },
      roles: [],
    } as never);

    const handler = createRouteHandler('GET', '/test', async () => ({
      status: 200,
      data: { ok: true },
    }));

    const authedReq = createRequest({ headers: { 'x-modelence-auth-token': 'token' } });

    await handler(authedReq, res, next);

    expect(mockAuthenticate).toHaveBeenCalledWith('token', { persistNewSession: false });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.send).toHaveBeenCalledWith({ ok: true });
  });

  test('ignores the cookie token when the route does not opt in (GET)', async () => {
    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    let capturedContext: Pick<Context, 'session' | 'user'> | undefined;
    const handler = createRouteHandler('GET', '/test', async (_params, context) => {
      capturedContext = context;
      return { status: 200, data: { ok: true } };
    });

    await handler(
      createRequest({ cookies: { authToken: 'cookie-token' } } as Partial<Request>),
      res,
      next
    );

    expect(mockAuthenticate).not.toHaveBeenCalled();
    expect(capturedContext?.user).toBeNull();
    expect(capturedContext?.session).toBeNull();
  });

  test('ignores the cookie token when the route does not opt in (POST)', async () => {
    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    let capturedContext: Pick<Context, 'session' | 'user'> | undefined;
    const handler = createRouteHandler('POST', '/test', async (_params, context) => {
      capturedContext = context;
      return { status: 200, data: { ok: true } };
    });

    await handler(
      createRequest({
        method: 'POST',
        headers: {
          'sec-fetch-site': 'same-origin',
          origin: 'https://app.example.com',
          host: 'app.example.com',
        },
        cookies: { authToken: 'cookie-token' },
      }),
      res,
      next
    );

    expect(mockAuthenticate).not.toHaveBeenCalled();
    expect(capturedContext?.user).toBeNull();
    expect(capturedContext?.session).toBeNull();
  });

  test('authenticates custom routes via cookie token', async () => {
    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    const handler = createRouteHandler(
      'GET',
      '/test',
      async () => ({
        status: 200,
        data: { ok: true },
      }),
      { cookie: true }
    );

    await handler(
      createRequest({ cookies: { authToken: 'cookie-token' } } as Partial<Request>),
      res,
      next
    );

    expect(mockAuthenticate).toHaveBeenCalledWith('cookie-token', { persistNewSession: false });
  });

  test('prefers x-modelence-auth-token over cookie token', async () => {
    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    const handler = createRouteHandler(
      'GET',
      '/test',
      async () => ({
        status: 200,
        data: { ok: true },
      }),
      { cookie: true }
    );

    await handler(
      createRequest({
        headers: { 'x-modelence-auth-token': 'header-token' },
        cookies: { authToken: 'cookie-token' },
      }),
      res,
      next
    );

    expect(mockAuthenticate).toHaveBeenCalledWith('header-token', { persistNewSession: false });
  });

  test('falls through to cookie token when x-modelence-auth-token is empty', async () => {
    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    const handler = createRouteHandler(
      'GET',
      '/test',
      async () => ({
        status: 200,
        data: { ok: true },
      }),
      { cookie: true }
    );

    await handler(
      createRequest({
        headers: { 'x-modelence-auth-token': '' },
        cookies: { authToken: 'cookie-token' },
      }),
      res,
      next
    );

    expect(mockAuthenticate).toHaveBeenCalledWith('cookie-token', { persistNewSession: false });
  });

  test('yields user: null on a cross-origin POST with only the cookie', async () => {
    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    let capturedContext: Pick<Context, 'session' | 'user'> | undefined;
    const handler = createRouteHandler(
      'POST',
      '/test',
      async (_params, context) => {
        capturedContext = context;
        return { status: 200, data: { ok: true } };
      },
      { cookie: true }
    );

    await handler(
      createRequest({
        method: 'POST',
        headers: {
          origin: 'https://attacker.example.com',
          host: 'app.example.com',
        },
        cookies: { authToken: 'cookie-token' },
      }),
      res,
      next
    );

    expect(mockAuthenticate).not.toHaveBeenCalled();
    expect(mockLogDebug).toHaveBeenCalledWith(
      'Ignoring authToken cookie on custom route from disallowed origin',
      expect.objectContaining({
        method: 'POST',
        path: '/test',
        origin: 'https://attacker.example.com',
      })
    );
    expect(capturedContext?.user).toBeNull();
    expect(capturedContext?.session).toBeNull();
  });

  test('authenticates a cross-origin POST when using the header token', async () => {
    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    mockAuthenticate.mockResolvedValue({
      session: { authToken: 'header-token', expiresAt: new Date(), userId: null },
      user: { id: '1', handle: 'testuser', roles: [], hasRole: vi.fn(), requireRole: vi.fn() },
      roles: [],
    } as never);
    let capturedContext: Pick<Context, 'session' | 'user'> | undefined;
    const handler = createRouteHandler('POST', '/test', async (_params, context) => {
      capturedContext = context;
      return { status: 200, data: { ok: true } };
    });

    await handler(
      createRequest({
        method: 'POST',
        headers: {
          'x-modelence-auth-token': 'header-token',
          origin: 'https://attacker.example.com',
          host: 'app.example.com',
        },
        cookies: { authToken: 'cookie-token' },
      }),
      res,
      next
    );

    expect(mockAuthenticate).toHaveBeenCalledWith('header-token', { persistNewSession: false });
    expect(capturedContext?.user).not.toBeNull();
    expect(capturedContext?.user?.id).toBe('1');
  });

  test('authenticates a same-origin POST with the cookie', async () => {
    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    mockAuthenticate.mockResolvedValue({
      session: { authToken: 'cookie-token', expiresAt: new Date(), userId: null },
      user: { id: '1', handle: 'testuser', roles: [], hasRole: vi.fn(), requireRole: vi.fn() },
      roles: [],
    } as never);
    let capturedContext: Pick<Context, 'session' | 'user'> | undefined;
    const handler = createRouteHandler(
      'POST',
      '/test',
      async (_params, context) => {
        capturedContext = context;
        return { status: 200, data: { ok: true } };
      },
      { cookie: true }
    );

    await handler(
      createRequest({
        method: 'POST',
        headers: {
          'sec-fetch-site': 'same-origin',
          origin: 'https://app.example.com',
          host: 'app.example.com',
        },
        cookies: { authToken: 'cookie-token' },
      }),
      res,
      next
    );

    expect(mockAuthenticate).toHaveBeenCalledWith('cookie-token', { persistNewSession: false });
    expect(capturedContext?.user).not.toBeNull();
    expect(capturedContext?.user?.id).toBe('1');
  });

  test('authenticates a cross-site GET with only the cookie', async () => {
    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    mockAuthenticate.mockResolvedValue({
      session: { authToken: 'cookie-token', expiresAt: new Date(), userId: null },
      user: { id: '1', handle: 'testuser', roles: [], hasRole: vi.fn(), requireRole: vi.fn() },
      roles: [],
    } as never);
    let capturedContext: Pick<Context, 'session' | 'user'> | undefined;
    const handler = createRouteHandler(
      'GET',
      '/test',
      async (_params, context) => {
        capturedContext = context;
        return { status: 200, data: { ok: true } };
      },
      { cookie: true }
    );

    await handler(
      createRequest({
        method: 'GET',
        headers: {
          'sec-fetch-site': 'cross-site',
          origin: 'https://attacker.example.com',
          host: 'app.example.com',
        },
        cookies: { authToken: 'cookie-token' },
      }),
      res,
      next
    );

    expect(mockAuthenticate).toHaveBeenCalledWith('cookie-token', { persistNewSession: false });
    expect(capturedContext?.user?.id).toBe('1');
  });

  test('authenticates a cross-site POST from an origin in security.allowedOrigins with the cookie', async () => {
    setSecurityConfig({ allowedOrigins: ['https://allowed.example.com'] });
    mockGetMongodbUri.mockReturnValue('mongodb://localhost');
    mockAuthenticate.mockResolvedValue({
      session: { authToken: 'cookie-token', expiresAt: new Date(), userId: null },
      user: { id: '1', handle: 'testuser', roles: [], hasRole: vi.fn(), requireRole: vi.fn() },
      roles: [],
    } as never);
    let capturedContext: Pick<Context, 'session' | 'user'> | undefined;
    const handler = createRouteHandler(
      'POST',
      '/test',
      async (_params, context) => {
        capturedContext = context;
        return { status: 200, data: { ok: true } };
      },
      { cookie: true }
    );

    await handler(
      createRequest({
        method: 'POST',
        headers: {
          'sec-fetch-site': 'cross-site',
          origin: 'https://allowed.example.com',
          host: 'app.example.com',
        },
        cookies: { authToken: 'cookie-token' },
      }),
      res,
      next
    );

    expect(mockAuthenticate).toHaveBeenCalledWith('cookie-token', { persistNewSession: false });
    expect(capturedContext?.user?.id).toBe('1');
  });

  test.each(['PUT', 'DELETE'])(
    'yields user: null and logs debug on a cross-site %s with only the cookie',
    async (httpMethod) => {
      mockGetMongodbUri.mockReturnValue('mongodb://localhost');
      let capturedContext: Pick<Context, 'session' | 'user'> | undefined;
      const handler = createRouteHandler(
        httpMethod,
        '/test',
        async (_params, context) => {
          capturedContext = context;
          return { status: 200, data: { ok: true } };
        },
        { cookie: true }
      );

      await handler(
        createRequest({
          method: httpMethod,
          headers: {
            'sec-fetch-site': 'cross-site',
            origin: 'https://attacker.example.com',
            host: 'app.example.com',
          },
          cookies: { authToken: 'cookie-token' },
        }),
        res,
        next
      );

      expect(mockAuthenticate).not.toHaveBeenCalled();
      expect(mockLogDebug).toHaveBeenCalledWith(
        'Ignoring authToken cookie on custom route from disallowed origin',
        expect.objectContaining({
          method: httpMethod,
          path: '/test',
          origin: 'https://attacker.example.com',
          secFetchSite: 'cross-site',
        })
      );
      expect(capturedContext?.user).toBeNull();
      expect(capturedContext?.session).toBeNull();
    }
  );

  test('applies custom headers before redirecting and does not send a body', async () => {
    const handler = createRouteHandler('GET', '/landing', async () => ({
      status: 302,
      headers: { 'Referrer-Policy': 'no-referrer' },
      redirect: '/destination',
    }));

    await handler(baseReq, res, next);

    expect(res.status).toHaveBeenCalledWith(302);
    // Header must be set before redirect flushes the response, otherwise it is lost.
    const setHeaderOrder = (res.setHeader as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    const redirectOrder = (res.redirect as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    expect(res.setHeader).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
    expect(setHeaderOrder).toBeLessThan(redirectOrder);
    expect(res.redirect).toHaveBeenCalledWith(302, '/destination');
    expect(res.send).not.toHaveBeenCalled();
  });

  test.each([301, 303, 307, 308])('keeps a %i status on redirects', async (status) => {
    const handler = createRouteHandler('GET', '/old', async () => ({
      status,
      redirect: '/new',
    }));

    await handler(baseReq, res, next);

    expect(res.redirect).toHaveBeenCalledWith(status, '/new');
  });

  test('redirects with 302 when no redirect status is given', async () => {
    const handler = createRouteHandler('GET', '/old', async () => ({ redirect: '/new' }));

    await handler(baseReq, res, next);

    expect(res.redirect).toHaveBeenCalledWith(302, '/new');
  });

  test('applies custom headers on a non-redirect response', async () => {
    const handler = createRouteHandler('GET', '/test', async () => ({
      status: 200,
      headers: { 'X-Custom': 'value' },
      data: { ok: true },
    }));

    await handler(baseReq, res, next);

    expect(res.setHeader).toHaveBeenCalledWith('X-Custom', 'value');
    expect(res.send).toHaveBeenCalledWith({ ok: true });
  });

  test('applies contentType before sending the response body', async () => {
    const handler = createRouteHandler('GET', '/report', async () => ({
      data: 'name,email\nAda,ada@example.com',
      contentType: 'text/csv; charset=utf-8',
    }));

    await handler(baseReq, res, next);

    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/csv; charset=utf-8');
    const contentTypeOrder = (res.setHeader as ReturnType<typeof vi.fn>).mock
      .invocationCallOrder[0];
    const sendOrder = (res.send as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    expect(contentTypeOrder).toBeLessThan(sendOrder);
    expect(res.send).toHaveBeenCalledWith('name,email\nAda,ada@example.com');
  });

  test('allows custom Content-Type headers to override contentType', async () => {
    const handler = createRouteHandler('GET', '/report', async () => ({
      data: 'report',
      contentType: 'text/csv',
      headers: { 'Content-Type': 'application/vnd.ms-excel' },
    }));

    await handler(baseReq, res, next);

    expect(res.setHeader).toHaveBeenNthCalledWith(1, 'Content-Type', 'text/csv');
    expect(res.setHeader).toHaveBeenNthCalledWith(2, 'Content-Type', 'application/vnd.ms-excel');
  });

  test('sends a 4xx ModelenceError without printing it', async () => {
    const error = new ValidationError('fail');
    const handler = createRouteHandler('GET', '/test', async () => {
      throw error;
    });

    await handler(baseReq, res, next);

    expect(mockLogError).not.toHaveBeenCalled();
    expect(mockCaptureError).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.send).toHaveBeenCalledWith('fail');
  });

  test('prints a 5xx ModelenceError once and sends its status', async () => {
    const error = new UpstreamError('upstream down');
    const handler = createRouteHandler('GET', '/test', async () => {
      throw error;
    });

    await handler(baseReq, res, next);

    expect(mockLogError).toHaveBeenCalledTimes(1);
    expect(mockLogError).toHaveBeenCalledWith('Error in route handler:', { error, path: '/test' });
    expect(mockCaptureError).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.send).toHaveBeenCalledWith('upstream down');
  });

  test('prints a generic error once and sends 500', async () => {
    const error = new Error('boom');
    const handler = createRouteHandler('GET', '/test', async () => {
      throw error;
    });

    await handler(baseReq, res, next);

    expect(mockLogError).toHaveBeenCalledTimes(1);
    expect(mockLogError).toHaveBeenCalledWith('Error in route handler:', { error, path: '/test' });
    expect(mockCaptureError).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.send).toHaveBeenCalledWith('Error: boom');
  });

  test('prints a thrown non-Error value once and sends 500', async () => {
    const handler = createRouteHandler('GET', '/test', async () => {
      throw 'string failure';
    });

    await handler(baseReq, res, next);

    expect(mockLogError).toHaveBeenCalledTimes(1);
    expect(mockLogError).toHaveBeenCalledWith('Error in route handler:', {
      error: 'string failure',
      path: '/test',
    });
    expect(mockCaptureError).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.send).toHaveBeenCalledWith('string failure');
  });

  test('logs a failure after the response ends without forwarding it to Express', async () => {
    const error = new Error('follow-up failed');
    const handler = createRouteHandler('GET', '/test', async ({ res }) => {
      res.send('complete');
      Object.defineProperties(res, {
        headersSent: { value: true },
        writableEnded: { value: true },
      });
      throw error;
    });

    await handler(baseReq, res, next);

    expect(mockLogError).toHaveBeenCalledWith('Error in route handler:', { error, path: '/test' });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
    expect(res.send).toHaveBeenCalledTimes(1);
    expect(res.send).toHaveBeenCalledWith('complete');
  });

  test.each([
    new Error('write failed'),
    new UpstreamError('source closed'),
    new ValidationError('invalid row'),
  ])('passes errors after a partial response to Express: %s', async (error) => {
    const handler = createRouteHandler('GET', '/test', async ({ res }) => {
      Object.defineProperty(res, 'headersSent', { value: true });
      throw error;
    });

    await handler(baseReq, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith(error);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.send).not.toHaveBeenCalled();
    expect(mockLogError).toHaveBeenCalledTimes(error instanceof ValidationError ? 0 : 1);
  });

  test.each([undefined, null, false, 'route', 'router', Object.create(null)])(
    'forwards thrown non-Errors as errors after headers are sent (case %#)',
    async (value) => {
      const handler = createRouteHandler('GET', '/test', async () => {
        throw value;
      });
      Object.defineProperty(res, 'headersSent', { value: true });
      await handler(baseReq, res, next);

      expect(next).toHaveBeenCalledWith(expect.any(Error));
      expect(res.send).not.toHaveBeenCalled();
    }
  );

  test('can send a 500 when the thrown value has no string representation', async () => {
    const handler = createRouteHandler('GET', '/test', async () => {
      throw Object.create(null);
    });

    await handler(baseReq, res, next);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.send).toHaveBeenCalledWith('Unknown error');
    expect(next).not.toHaveBeenCalled();
  });

  describe('with express', () => {
    // a real response, since express 4 reads res.send(<number>) as a status code
    async function get(data: unknown, options: { status?: number; contentType?: string } = {}) {
      const app = express();
      app.get(
        '/test',
        createRouteHandler('GET', '/test', async () => ({ data, ...options }))
      );
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const { port } = server.address() as AddressInfo;
        const response = await fetch(`http://127.0.0.1:${port}/test`);
        return {
          status: response.status,
          contentType: response.headers.get('content-type'),
          body: await response.text(),
        };
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    }

    test.each([3, 0, -1.5])('sends the number %s as json', async (data) => {
      await expect(get(data)).resolves.toEqual({
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: String(data),
      });
      expect(mockLogError).not.toHaveBeenCalled();
    });

    test('keeps the status when the number looks like one', async () => {
      await expect(get(404, { status: 201 })).resolves.toMatchObject({ status: 201, body: '404' });
    });

    test('keeps contentType for a number', async () => {
      await expect(get(42, { contentType: 'text/plain' })).resolves.toMatchObject({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: '42',
      });
    });
  });
});
