import { ObjectId } from 'mongodb';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { InactiveUserError, ValidationError } from '../error';

const mockConsumeOAuthExchangeCode = vi.fn();
const FRESH_AUTH_TOKEN = 'fresh-auth-token';
const mockStartUserSession = vi.fn(async (_previousAuthToken: string | null, userId: unknown) => ({
  authToken: FRESH_AUTH_TOKEN,
  userId,
  expiresAt: new Date(),
}));
const mockFindOne = vi.fn();
const mockSetAuthTokenCookie = vi.fn();
const mockConsumeRateLimit = vi.fn();
const mockGetAuthConfig = vi.fn<() => Record<string, unknown>>();
const mockLinkOAuthProvider = vi.fn();
const mockBackfillOAuthProfile = vi.fn();

vi.doMock('./session', () => ({
  consumeOAuthExchangeCode: mockConsumeOAuthExchangeCode,
  startUserSession: mockStartUserSession,
  setAuthTokenCookie: mockSetAuthTokenCookie,
}));

vi.doMock('./oauthAccountUpdate', () => ({
  linkOAuthProvider: mockLinkOAuthProvider,
  backfillOAuthProfile: mockBackfillOAuthProfile,
}));

vi.doMock('./db', () => ({
  usersCollection: { findOne: mockFindOne },
}));

vi.doMock('@/server', () => ({
  consumeRateLimit: mockConsumeRateLimit,
}));

vi.doMock('@/app/authConfig', () => ({
  getAuthConfig: mockGetAuthConfig,
}));

const { handleLoginWithOAuth } = await import('./loginWithOAuth');

const USER_ID = new ObjectId();

const userDoc = {
  _id: USER_ID,
  handle: 'user',
  roles: [],
  status: 'active',
};

function makeContext(overrides: Record<string, unknown> = {}) {
  return {
    session: { authToken: 'session-token', userId: null, expiresAt: new Date() },
    connectionInfo: { ip: '1.2.3.4' },
    ...overrides,
  } as never;
}

describe('auth/loginWithOAuth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthConfig.mockReturnValue({});
    mockConsumeOAuthExchangeCode.mockResolvedValue({
      userId: USER_ID.toString(),
      provider: 'google',
    });
    mockFindOne.mockResolvedValue(userDoc);
  });

  test('redeems a valid code and binds the session to the user', async () => {
    const result = await handleLoginWithOAuth({ code: 'valid-code' }, makeContext());

    expect(mockConsumeOAuthExchangeCode).toHaveBeenCalledWith('valid-code', undefined);
    expect(mockStartUserSession).toHaveBeenCalledWith('session-token', USER_ID);
    expect(result).toEqual({
      user: expect.objectContaining({ id: USER_ID, handle: 'user' }),
      session: { authToken: FRESH_AUTH_TOKEN },
    });
  });

  test('issues a new token instead of authenticating the pre-login one', async () => {
    const res = {};
    const result = await handleLoginWithOAuth({ code: 'valid-code' }, makeContext({ res }));

    // A token planted before sign-in must not become the user's session.
    expect(result).toMatchObject({ session: { authToken: FRESH_AUTH_TOKEN } });
    expect(mockSetAuthTokenCookie).toHaveBeenCalledWith(res, FRESH_AUTH_TOKEN);
    expect(mockSetAuthTokenCookie).not.toHaveBeenCalledWith(res, 'session-token');
  });

  test('forwards the code verifier so the device binding can be checked', async () => {
    await handleLoginWithOAuth(
      { code: 'valid-code', codeVerifier: 'device-verifier' },
      makeContext()
    );

    expect(mockConsumeOAuthExchangeCode).toHaveBeenCalledWith('valid-code', 'device-verifier');
  });

  // Mirrors handleLoginWithPassword: an authenticated session must not be
  // silently rebound to another account by a code arriving from anywhere.
  test('refuses to rebind an already-authenticated session', async () => {
    await expect(
      handleLoginWithOAuth({ code: 'valid-code' }, makeContext({ user: userDoc }))
    ).rejects.toThrow('User is already authenticated');

    expect(mockConsumeOAuthExchangeCode).not.toHaveBeenCalled();
    expect(mockStartUserSession).not.toHaveBeenCalled();
  });

  test('excludes deleted and disabled users from the lookup', async () => {
    await handleLoginWithOAuth({ code: 'valid-code' }, makeContext());

    expect(mockFindOne).toHaveBeenCalledWith({
      _id: USER_ID,
      status: { $nin: ['deleted', 'disabled'] },
    });
  });

  test('rejects an unknown or already-redeemed code', async () => {
    mockConsumeOAuthExchangeCode.mockResolvedValue(null);

    await expect(handleLoginWithOAuth({ code: 'spent' }, makeContext())).rejects.toThrow(
      'Invalid or expired sign-in code'
    );
    expect(mockStartUserSession).not.toHaveBeenCalled();
  });

  test('rejects when the account was disabled after the code was minted', async () => {
    mockFindOne.mockResolvedValue(null);

    await expect(handleLoginWithOAuth({ code: 'valid-code' }, makeContext())).rejects.toThrow(
      'Invalid or expired sign-in code'
    );
    expect(mockStartUserSession).not.toHaveBeenCalled();
  });

  // The message must not distinguish these cases, or it becomes a probe for
  // which codes exist.
  test('reports unknown and disabled-user failures identically', async () => {
    mockConsumeOAuthExchangeCode.mockResolvedValue(null);
    const unknown = await handleLoginWithOAuth({ code: 'x' }, makeContext()).catch((e) => e);

    mockConsumeOAuthExchangeCode.mockResolvedValue({
      userId: USER_ID.toString(),
      provider: 'google',
    });
    mockFindOne.mockResolvedValue(null);
    const disabled = await handleLoginWithOAuth({ code: 'y' }, makeContext()).catch((e) => e);

    expect(unknown.message).toBe(disabled.message);
  });

  test('rejects a malformed userId without querying', async () => {
    mockConsumeOAuthExchangeCode.mockResolvedValue({
      userId: 'not-an-objectid',
      provider: 'google',
    });

    await expect(handleLoginWithOAuth({ code: 'valid-code' }, makeContext())).rejects.toThrow(
      'Invalid or expired sign-in code'
    );
    expect(mockFindOne).not.toHaveBeenCalled();
  });

  test('rejects a missing or non-string code before consuming anything', async () => {
    await expect(handleLoginWithOAuth({}, makeContext())).rejects.toThrow();
    await expect(handleLoginWithOAuth({ code: '' }, makeContext())).rejects.toThrow();

    expect(mockConsumeOAuthExchangeCode).not.toHaveBeenCalled();
  });

  test('throws when no session is initialized', async () => {
    await expect(
      handleLoginWithOAuth({ code: 'valid-code' }, makeContext({ session: null }))
    ).rejects.toThrow('Session is not initialized');
  });

  test('rate-limits by IP', async () => {
    await handleLoginWithOAuth({ code: 'valid-code' }, makeContext());

    expect(mockConsumeRateLimit).toHaveBeenCalledWith({
      bucket: 'oauthExchange',
      type: 'ip',
      value: '1.2.3.4',
    });
  });

  test('skips the rate limit when no IP is available', async () => {
    await handleLoginWithOAuth({ code: 'valid-code' }, makeContext({ connectionInfo: {} }));

    expect(mockConsumeRateLimit).not.toHaveBeenCalled();
  });

  test('fires onAfterLogin with the provider the code was minted for', async () => {
    const onAfterLogin = vi.fn();
    mockGetAuthConfig.mockReturnValue({ onAfterLogin });
    mockConsumeOAuthExchangeCode.mockResolvedValue({
      userId: USER_ID.toString(),
      provider: 'github',
    });

    await handleLoginWithOAuth({ code: 'valid-code' }, makeContext());

    expect(onAfterLogin).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'github', user: userDoc })
    );
  });

  test('fires onLoginError once the provider is known', async () => {
    const onLoginError = vi.fn();
    mockGetAuthConfig.mockReturnValue({ onLoginError });
    mockFindOne.mockResolvedValue(null);

    await expect(handleLoginWithOAuth({ code: 'valid-code' }, makeContext())).rejects.toThrow();

    expect(onLoginError).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'google', error: expect.any(Error) })
    );
  });

  // Before the code is redeemed there is no provider to attribute a failure to.
  test('does not fire onLoginError when the provider is still unknown', async () => {
    const onLoginError = vi.fn();
    mockGetAuthConfig.mockReturnValue({ onLoginError });
    mockConsumeOAuthExchangeCode.mockResolvedValue(null);

    await expect(handleLoginWithOAuth({ code: 'spent' }, makeContext())).rejects.toThrow();

    expect(onLoginError).not.toHaveBeenCalled();
  });

  describe('onBeforeLogin', () => {
    test('runs with the redeemed user before the session is created', async () => {
      const onBeforeLogin = vi.fn();
      mockGetAuthConfig.mockReturnValue({ onBeforeLogin });

      await handleLoginWithOAuth({ code: 'valid-code' }, makeContext());

      expect(onBeforeLogin).toHaveBeenCalledTimes(1);
      expect(onBeforeLogin).toHaveBeenCalledWith({
        provider: 'google',
        user: userDoc,
        connectionInfo: { ip: '1.2.3.4' },
      });
      expect(onBeforeLogin.mock.invocationCallOrder[0]).toBeLessThan(
        mockStartUserSession.mock.invocationCallOrder[0]
      );
    });

    test('a rejecting hook creates no session and reports the error once', async () => {
      const rejection = new ValidationError('Use your company SSO to sign in');
      const onBeforeLogin = vi.fn().mockRejectedValue(rejection);
      const onAfterLogin = vi.fn();
      const onLoginError = vi.fn();
      const loginOnError = vi.fn();
      mockGetAuthConfig.mockReturnValue({
        onBeforeLogin,
        onAfterLogin,
        onLoginError,
        login: { onError: loginOnError },
      });
      const res = {};

      await expect(handleLoginWithOAuth({ code: 'valid-code' }, makeContext({ res }))).rejects.toBe(
        rejection
      );

      expect(mockStartUserSession).not.toHaveBeenCalled();
      expect(mockSetAuthTokenCookie).not.toHaveBeenCalled();
      expect(onAfterLogin).not.toHaveBeenCalled();
      expect(onLoginError).toHaveBeenCalledTimes(1);
      expect(onLoginError).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'google', error: rejection })
      );
      expect(loginOnError).toHaveBeenCalledWith(rejection);
    });

    test('is not called when the account is no longer active', async () => {
      const onBeforeLogin = vi.fn();
      mockGetAuthConfig.mockReturnValue({ onBeforeLogin });
      mockFindOne.mockResolvedValue(null);

      await expect(handleLoginWithOAuth({ code: 'valid-code' }, makeContext())).rejects.toThrow(
        'Invalid or expired sign-in code'
      );
      expect(onBeforeLogin).not.toHaveBeenCalled();
    });

    test('rejects redemption with invalid code error when startUserSession throws InactiveUserError', async () => {
      const onAfterLogin = vi.fn();
      const onLoginError = vi.fn();
      mockGetAuthConfig.mockReturnValue({ onAfterLogin, onLoginError });
      mockStartUserSession.mockRejectedValueOnce(new InactiveUserError());
      const res = {};

      await expect(
        handleLoginWithOAuth({ code: 'valid-code' }, makeContext({ res }))
      ).rejects.toThrow('Invalid or expired sign-in code');

      expect(mockSetAuthTokenCookie).not.toHaveBeenCalled();
      expect(onAfterLogin).not.toHaveBeenCalled();
      expect(onLoginError).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'google',
          error: expect.objectContaining({ message: 'Invalid or expired sign-in code' }),
        })
      );
    });

    // The callback created this account after onBeforeSignup passed; a veto
    // here would leave a new account with no session.
    test('is skipped for a code minted for a new account', async () => {
      const onBeforeLogin = vi.fn();
      mockGetAuthConfig.mockReturnValue({ onBeforeLogin });
      mockConsumeOAuthExchangeCode.mockResolvedValue({
        userId: USER_ID.toString(),
        provider: 'google',
        isSignup: true,
      });

      await handleLoginWithOAuth({ code: 'valid-code' }, makeContext());

      expect(onBeforeLogin).not.toHaveBeenCalled();
      expect(mockStartUserSession).toHaveBeenCalledWith('session-token', USER_ID);
    });
  });

  describe('writes deferred from the callback', () => {
    const linkedUser = { ...userDoc, authMethods: { google: { id: 'google-id' } } };

    beforeEach(() => {
      mockConsumeOAuthExchangeCode.mockResolvedValue({
        userId: USER_ID.toString(),
        provider: 'google',
        isSignup: false,
        pendingLogin: { linkProviderId: 'google-id', firstName: 'Ada' },
      });
      mockLinkOAuthProvider.mockResolvedValue(linkedUser);
    });

    test('links the provider after onBeforeLogin passes', async () => {
      const onBeforeLogin = vi.fn();
      const onAfterLogin = vi.fn();
      mockGetAuthConfig.mockReturnValue({ onBeforeLogin, onAfterLogin });

      await handleLoginWithOAuth({ code: 'valid-code' }, makeContext());

      // The hook sees the account as stored before this login, like on web.
      expect(onBeforeLogin).toHaveBeenCalledWith(expect.objectContaining({ user: userDoc }));
      expect(mockLinkOAuthProvider).toHaveBeenCalledWith(userDoc, 'google', 'google-id', {
        firstName: 'Ada',
      });
      expect(onBeforeLogin.mock.invocationCallOrder[0]).toBeLessThan(
        mockLinkOAuthProvider.mock.invocationCallOrder[0]
      );
      expect(onAfterLogin).toHaveBeenCalledWith(expect.objectContaining({ user: linkedUser }));
    });

    test('a rejected login writes nothing', async () => {
      const onBeforeLogin = vi.fn().mockRejectedValue(new ValidationError('Locked'));
      mockGetAuthConfig.mockReturnValue({ onBeforeLogin });

      await expect(handleLoginWithOAuth({ code: 'valid-code' }, makeContext())).rejects.toThrow(
        'Locked'
      );

      expect(mockLinkOAuthProvider).not.toHaveBeenCalled();
      expect(mockBackfillOAuthProfile).not.toHaveBeenCalled();
    });

    test('fails without a session when the link no longer applies', async () => {
      mockLinkOAuthProvider.mockResolvedValue(null);

      await expect(
        handleLoginWithOAuth({ code: 'valid-code' }, makeContext())
      ).rejects.toMatchObject({ code: 'EMAIL_EXISTS' });

      expect(mockStartUserSession).not.toHaveBeenCalled();
    });

    test('backfills the profile when there is nothing to link', async () => {
      const backfilledUser = { ...userDoc, firstName: 'Ada' };
      mockConsumeOAuthExchangeCode.mockResolvedValue({
        userId: USER_ID.toString(),
        provider: 'google',
        isSignup: false,
        pendingLogin: { firstName: 'Ada' },
      });
      mockBackfillOAuthProfile.mockResolvedValue(backfilledUser);

      const result = await handleLoginWithOAuth({ code: 'valid-code' }, makeContext());

      expect(mockBackfillOAuthProfile).toHaveBeenCalledWith(userDoc, { firstName: 'Ada' });
      expect(mockLinkOAuthProvider).not.toHaveBeenCalled();
      expect(result.user).toEqual(expect.objectContaining({ firstName: 'Ada' }));
    });
  });
});
