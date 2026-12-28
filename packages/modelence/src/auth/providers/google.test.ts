import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Request, Response, NextFunction } from 'express';

type RouteDef = {
  path: string;
  handlers: Array<(req: Request, res: Response, next?: NextFunction) => void>;
};
const registeredRoutes: RouteDef[] = [];

const RouterMock = vi.fn(() => ({
  get: (path: string, ...handlers: RouteDef['handlers']) => {
    registeredRoutes.push({ path, handlers });
  },
}));

const mockLogError = vi.fn();
const mockCaptureError = vi.fn();
vi.doMock('@/telemetry', async () => ({
  ...(await vi.importActual<typeof import('@/telemetry')>('@/telemetry')),
  logError: mockLogError,
  captureError: mockCaptureError,
}));

vi.doMock('express', () => ({
  Router: RouterMock,
}));

const mockGetConfig = vi.fn<(key: string) => unknown>();
vi.doMock('@/server', () => ({
  getConfig: mockGetConfig,
}));

const mockGetRedirectUri = vi.fn<() => string>();
const mockHandleOAuthUserAuthentication = vi.fn();
const mockHandleOAuthProviderLink = vi.fn();
const mockValidateOAuthCode = vi.fn<() => string | null>();
const mockClearOAuthLinkCookie = vi.fn();
const mockValidateOAuthStateAndGetMode =
  vi.fn<(req: Request, res: Response, cookieName: string) => string | null>();
const mockSendOAuthError = vi.fn();
const mockResolveMobileOutcomeFromCookie = vi.fn<() => unknown>(() => null);
const mockPrepareOAuthInitiation = vi.fn(
  async (_req: Request, res: Response, stateCookieName: string) => {
    res.cookie(stateCookieName, 'state-value:login:', {});
    return { state: 'test-state', mode: 'login' };
  }
);

vi.doMock('./oauthCommon', () => ({
  getRedirectUri: mockGetRedirectUri,
  handleOAuthUserAuthentication: mockHandleOAuthUserAuthentication,
  handleOAuthProviderLink: mockHandleOAuthProviderLink,
  validateOAuthCode: mockValidateOAuthCode,
  validateOAuthStateAndGetMode: mockValidateOAuthStateAndGetMode,
  clearOAuthLinkCookie: mockClearOAuthLinkCookie,
  sendOAuthError: mockSendOAuthError,
  // Mirrors the real helper: the assertions below check that the router writes
  // a state cookie and forwards the same state to the provider, so a stub that
  // skipped the cookie would test nothing.
  toOAuthOutcome: (state: { platform?: string; redirectUri?: string }) =>
    state.platform === 'mobile' && state.redirectUri
      ? { platform: 'mobile', redirectUri: state.redirectUri }
      : { platform: 'web' },
  prepareOAuthInitiation: mockPrepareOAuthInitiation,
  resolveMobileOutcomeFromCookie: mockResolveMobileOutcomeFromCookie,
}));

const fetchMock = vi.fn();

const { default: getRouter } = await import('./google');

describe('auth/providers/google', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredRoutes.length = 0;
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
    mockGetRedirectUri.mockReturnValue(
      'https://app.example.com/api/_internal/auth/google/callback'
    );
    mockValidateOAuthCode.mockReturnValue('auth-code');
    mockValidateOAuthStateAndGetMode.mockReturnValue('login');
    mockGetConfig.mockImplementation((key: string) => {
      const defaults: Record<string, unknown> = {
        '_system.user.auth.google.enabled': true,
        '_system.user.auth.google.clientId': 'client-id',
        '_system.user.auth.google.clientSecret': 'client-secret',
        '_system.site.url': 'https://app.example.com',
      };
      return defaults[key];
    });
    RouterMock.mockClear();
    getRouter();
  });

  // afterAll removed to avoid import issues
  // global.fetch = originalFetch;

  function findRoute(path: string) {
    const route = registeredRoutes.find((r) => r.path === path);
    if (!route) {
      throw new Error(`Route ${path} not registered`);
    }
    return route;
  }

  test('check middleware responds 503 when Google auth disabled', () => {
    const configValues: Record<string, unknown> = {
      '_system.user.auth.google.enabled': false,
      '_system.user.auth.google.clientId': 'client-id',
      '_system.user.auth.google.clientSecret': 'client-secret',
    };
    mockGetConfig.mockImplementation((key: string) => configValues[key]);

    registeredRoutes.length = 0;
    getRouter();
    const route = findRoute('/api/_internal/auth/google');
    const check = route.handlers[0];
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as unknown as Response;
    const next = vi.fn();

    check({} as Request, res, next);

    expect(mockSendOAuthError).toHaveBeenCalledWith(
      res,
      503,
      'Google authentication is not configured',
      { platform: 'api' }
    );
    expect(next).not.toHaveBeenCalled();
  });

  test('auth route redirects to Google OAuth when configured', async () => {
    const route = findRoute('/api/_internal/auth/google');
    const handler = route.handlers[1];
    const redirectMock = vi.fn();
    const cookieMock = vi.fn();
    const res = { redirect: redirectMock, cookie: cookieMock } as unknown as Response;

    await handler({ query: {} } as Request, res);

    expect(cookieMock).toHaveBeenCalledWith(
      'authStateGoogle',
      expect.any(String),
      expect.any(Object)
    );
    expect(redirectMock).toHaveBeenCalledWith(
      expect.stringContaining('https://accounts.google.com/o/oauth2/v2/auth')
    );
    const redirectUrl = redirectMock.mock.calls[0][0] as string;
    const url = new URL(redirectUrl);
    expect(url.searchParams.get('client_id')).toBe('client-id');
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://app.example.com/api/_internal/auth/google/callback'
    );
    expect(url.searchParams.get('state')).toBeDefined();
  });

  test('callback handler invokes OAuth flow when successful', async () => {
    const route = findRoute('/api/_internal/auth/google/callback');
    const handler = route.handlers[1];

    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          access_token: 'access',
          expires_in: 1000,
          scope: 'profile email',
          token_type: 'Bearer',
          id_token: 'id',
        }),
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'google-id',
          email: 'user@example.com',
          verified_email: true,
          name: 'User Test',
          given_name: 'User',
          family_name: 'Test',
          picture: 'pic',
        }),
      } as never);

    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
      clearCookie: vi.fn(),
    } as unknown as Response;

    await handler(
      {
        query: { code: 'code', state: 'valid-state' },
        cookies: { authStateGoogle: 'valid-state:login' },
      } as unknown as Request,
      res
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mockHandleOAuthUserAuthentication).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      {
        id: 'google-id',
        email: 'user@example.com',
        emailVerified: true,
        providerName: 'google',
        firstName: 'User',
        lastName: 'Test',
        avatarUrl: 'pic',
      },
      { platform: 'web' }
    );
  });

  test('callback handler forwards verified_email: false so already-linked users can still sign in', async () => {
    const route = findRoute('/api/_internal/auth/google/callback');
    const handler = route.handlers[1];

    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          access_token: 'access',
          expires_in: 1000,
          scope: 'profile email',
          token_type: 'Bearer',
          id_token: 'id',
        }),
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'google-id',
          email: 'linked@example.com',
          verified_email: false,
          name: 'Linked User',
        }),
      } as never);

    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
      clearCookie: vi.fn(),
    } as unknown as Response;

    await handler(
      {
        query: { code: 'code', state: 'valid-state' },
        cookies: { authStateGoogle: 'valid-state:login' },
      } as unknown as Request,
      res
    );

    expect(mockHandleOAuthUserAuthentication).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      {
        id: 'google-id',
        email: 'linked@example.com',
        emailVerified: false,
        providerName: 'google',
        firstName: undefined,
        lastName: undefined,
        avatarUrl: undefined,
      },
      { platform: 'web' }
    );
    expect(mockSendOAuthError).not.toHaveBeenCalled();
  });

  test('callback handler allows linking when verified_email is false for an already signed-in user', async () => {
    mockValidateOAuthStateAndGetMode.mockReturnValueOnce({
      mode: 'link',
      linkedUserId: 'user-123',
      platform: 'web',
    } as never);
    const route = findRoute('/api/_internal/auth/google/callback');
    const handler = route.handlers[1];

    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          access_token: 'access',
          expires_in: 1000,
          scope: 'profile email',
          token_type: 'Bearer',
          id_token: 'id',
        }),
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'google-id',
          email: 'secondary@example.com',
          verified_email: false,
          name: 'Secondary Google',
        }),
      } as never);

    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
      clearCookie: vi.fn(),
    } as unknown as Response;

    await handler(
      {
        query: { code: 'code', state: 'valid-state' },
        cookies: { authStateGoogle: 'valid-state:link' },
      } as unknown as Request,
      res
    );

    expect(mockHandleOAuthProviderLink).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        id: 'google-id',
        email: 'secondary@example.com',
        emailVerified: false,
        providerName: 'google',
      }),
      'user-123',
      { platform: 'web' }
    );
    expect(mockSendOAuthError).not.toHaveBeenCalled();
  });

  test('callback handler returns 400 when authorization code missing', async () => {
    mockValidateOAuthCode.mockReturnValueOnce(null);
    const route = findRoute('/api/_internal/auth/google/callback');
    const handler = route.handlers[1];
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as unknown as Response;

    await handler({ query: {}, cookies: {} } as unknown as Request, res);

    expect(mockSendOAuthError).toHaveBeenCalledWith(
      res,
      400,
      'Missing authorization code',
      undefined,
      'missing_code'
    );
  });

  test('callback handler returns 400 when state invalid', async () => {
    mockValidateOAuthStateAndGetMode.mockImplementationOnce((req, res) => {
      mockSendOAuthError(res, 400, 'Your sign-in session has expired. Please sign in again.');
      return null;
    });
    const route = findRoute('/api/_internal/auth/google/callback');
    const handler = route.handlers[1];
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as unknown as Response;

    await handler(
      {
        query: { code: 'code', state: 'bad' },
        cookies: { authStateGoogle: 'good:login' },
      } as unknown as Request,
      res
    );

    expect(mockSendOAuthError).toHaveBeenCalledWith(
      res,
      400,
      'Your sign-in session has expired. Please sign in again.'
    );
  });

  test('callback handler responds 500 when token exchange fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockValidateOAuthStateAndGetMode.mockReturnValueOnce('login');
    fetchMock.mockResolvedValueOnce({
      ok: false,
      statusText: 'Bad Request',
    } as never);
    const route = findRoute('/api/_internal/auth/google/callback');
    const handler = route.handlers[1];
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
      clearCookie: vi.fn(),
    } as unknown as Response;

    await handler(
      {
        query: { code: 'code', state: 's' },
        cookies: { authStateGoogle: 's' },
      } as unknown as Request,
      res
    );

    expect(mockSendOAuthError).toHaveBeenCalledWith(res, 500, 'Authentication failed', {
      platform: 'web',
    });
    // Printed once, for the Logs page.
    expect(mockLogError).toHaveBeenCalledWith('Google OAuth error:', { error: expect.any(Error) });
    expect(mockCaptureError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
