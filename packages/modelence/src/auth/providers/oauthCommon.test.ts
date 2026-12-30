import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Request, Response } from 'express';
import { MongoServerError, ObjectId } from 'mongodb';
import { InactiveUserError, ModelenceError, ValidationError } from '@/error';

const mockUsersFindOne = vi.fn();
const mockUsersInsertOne = vi.fn();
const mockUsersUpdateOne = vi.fn();
const mockStartUserSession = vi.fn();
const mockGetAuthConfig = vi.fn();
const mockGetCallContext = vi.fn();
const mockGetConfig = vi.fn();
const mockResolveUniqueHandle = vi.fn();
const mockIssueOAuthExchangeCode = vi.fn();

const mockLogError = vi.fn();
const mockCaptureError = vi.fn();
vi.doMock('@/telemetry', async () => ({
  ...(await vi.importActual<typeof import('@/telemetry')>('@/telemetry')),
  logError: mockLogError,
  captureError: mockCaptureError,
}));

vi.doMock('../db', () => ({
  usersCollection: {
    findOne: mockUsersFindOne,
    insertOne: mockUsersInsertOne,
    updateOne: mockUsersUpdateOne,
  },
}));

vi.doMock('../session', () => ({
  startUserSession: mockStartUserSession,
  setAuthTokenCookie: vi.fn((res: Response, authToken: string) => {
    res.cookie('authToken', authToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      path: '/',
    });
  }),
  consumeLinkNonce: vi.fn(),
  issueOAuthExchangeCode: mockIssueOAuthExchangeCode,
}));

vi.doMock('@/app/authConfig', () => ({
  getAuthConfig: mockGetAuthConfig,
}));

vi.doMock('@/app/server', () => ({
  getCallContext: mockGetCallContext,
}));

vi.doMock('@/config/server', () => ({
  getConfig: mockGetConfig,
}));

vi.doMock('../utils', async () => ({
  fireAuthHook: (await vi.importActual<typeof import('../utils')>('../utils')).fireAuthHook,
  resolveUniqueHandle: mockResolveUniqueHandle,
}));

const localConfig = await import('@/config/local');
const moduleExports = await import('./oauthCommon');

describe('auth/providers/oauthCommon', () => {
  const res = {
    cookie: vi.fn(),
    status: vi.fn().mockReturnThis(),
    redirect: vi.fn(),
    json: vi.fn(),
    send: vi.fn(),
  } as unknown as Response;

  const req = {} as Request;

  const authConfig = {
    login: {
      onSuccess: vi.fn(),
      onError: vi.fn(),
    },
    onAfterLogin: vi.fn(),
    onLoginError: vi.fn(),
    signup: {
      onSuccess: vi.fn(),
      onError: vi.fn(),
    },
    onAfterSignup: vi.fn(),
    onSignupError: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockUsersFindOne.mockReset();
    mockUsersInsertOne.mockReset();
    mockUsersUpdateOne.mockReset();
    mockStartUserSession.mockReset();
    mockGetAuthConfig.mockReset();
    mockGetCallContext.mockReset();
    mockGetConfig.mockReset();

    mockStartUserSession.mockResolvedValue({ authToken: 'tok' } as never);
    mockGetAuthConfig.mockReturnValue(authConfig);
    mockGetCallContext.mockResolvedValue({
      session: { authToken: 'token' },
      connectionInfo: { ip: '1.1.1.1' },
    } as never);
    mockGetConfig.mockReturnValue('https://app.example.com');
    mockResolveUniqueHandle.mockImplementation(
      async (_raw: unknown, email: unknown) => (email as string).split('@')[0]
    );
  });

  describe('authenticateUser', () => {
    test('creates session and sets cookie', async () => {
      const createdSession = { authToken: 'tok', userId: new ObjectId(), expiresAt: new Date() };
      mockStartUserSession.mockResolvedValue(createdSession as never);
      const userId = createdSession.userId!;

      const result = await moduleExports.authenticateUser(
        res,
        userId,
        'google',
        { platform: 'web' },
        {},
        'prev-tok'
      );

      expect(mockStartUserSession).toHaveBeenCalledWith('prev-tok', userId);
      expect(result).toEqual(createdSession);
      expect(res.cookie).toHaveBeenCalledWith(
        'authToken',
        'tok',
        expect.objectContaining({
          httpOnly: true,
          sameSite: 'strict',
          path: '/',
        })
      );
      // res.redirect sets 302 itself; asserting the redirect is the contract.
      expect(res.redirect).toHaveBeenCalledWith('/');
    });
  });

  describe('getRedirectUri', () => {
    test('builds redirect URI from config', () => {
      mockGetConfig.mockReturnValue('https://app.example.com');

      const uri = moduleExports.getRedirectUri('google');

      expect(uri).toBe('https://app.example.com/api/_internal/auth/google/callback');
    });
  });

  describe('validateOAuthCode', () => {
    test.each([
      { code: null, expected: null },
      { code: 123, expected: null },
      { code: 'abc', expected: 'abc' },
    ])('returns $expected for $code', ({ code, expected }) => {
      expect(moduleExports.validateOAuthCode(code as never)).toBe(expected);
    });
  });

  describe('handleOAuthUserAuthentication', () => {
    describe('Flow: Existing Provider Account', () => {
      test('logs in existing user via provider id without backfill when fields exist', async () => {
        const existingUser = {
          _id: new ObjectId(),
          handle: 'demo',
          status: 'active',
          firstName: 'Existing',
          lastName: 'User',
          avatarUrl: 'https://existing-pic.com',
        };
        mockUsersFindOne.mockResolvedValueOnce(existingUser as never);
        const userData = {
          id: 'provider-id',
          email: 'user@example.com',
          emailVerified: true,
          providerName: 'google' as const,
          firstName: 'New',
          lastName: 'Name',
          avatarUrl: 'https://new-pic.com',
        };

        const preLoginSession = {
          authToken: 'token',
          userId: new ObjectId(),
          expiresAt: new Date(),
        };
        const newSession = {
          authToken: 'new-tok',
          userId: existingUser._id,
          expiresAt: new Date(),
        };
        mockGetCallContext.mockResolvedValueOnce({
          session: preLoginSession,
          connectionInfo: { ip: '1.1.1.1' },
        } as never);
        mockStartUserSession.mockResolvedValueOnce(newSession as never);

        await moduleExports.handleOAuthUserAuthentication(req, res, userData);

        expect(mockUsersFindOne).toHaveBeenCalledWith({
          'authMethods.google.id': 'provider-id',
        });
        expect(mockUsersUpdateOne).not.toHaveBeenCalled();
        expect(mockStartUserSession).toHaveBeenCalledWith('token', existingUser._id);
        expect(authConfig.onAfterLogin).toHaveBeenCalledWith(
          expect.objectContaining({ user: existingUser, session: newSession })
        );
        expect(authConfig.login.onSuccess).toHaveBeenCalledWith(existingUser);
      });

      test('allows an already-linked user to sign in when emailVerified is false', async () => {
        const existingUser = {
          _id: new ObjectId(),
          handle: 'demo',
          status: 'active',
          firstName: 'Existing',
          lastName: 'User',
          avatarUrl: 'https://existing-pic.com',
        };
        mockUsersFindOne.mockResolvedValueOnce(existingUser as never);

        await moduleExports.handleOAuthUserAuthentication(req, res, {
          id: 'provider-id',
          email: 'linked@example.com',
          emailVerified: false,
          providerName: 'google',
        });

        expect(mockStartUserSession).toHaveBeenCalledWith('token', existingUser._id);
        expect(res.redirect).toHaveBeenCalledWith('/');
        expect(res.status).not.toHaveBeenCalled();
      });

      test('a failing login hook does not fail the OAuth login', async () => {
        const existingUser = {
          _id: new ObjectId(),
          handle: 'demo',
          status: 'active',
          firstName: 'Existing',
          lastName: 'User',
          avatarUrl: 'https://existing-pic.com',
        };
        mockUsersFindOne.mockResolvedValueOnce(existingUser as never);
        authConfig.onAfterLogin.mockImplementationOnce(() => {
          throw new Error('analytics down');
        });
        authConfig.login.onSuccess.mockRejectedValueOnce(new Error('async analytics down'));
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        try {
          await moduleExports.handleOAuthUserAuthentication(req, res, {
            id: 'provider-id',
            email: 'user@example.com',
            emailVerified: true,
            providerName: 'google',
          });
          await new Promise((resolve) => setImmediate(resolve));

          expect(res.redirect).toHaveBeenCalledWith('/');
          expect(res.status).not.toHaveBeenCalled();
          expect(authConfig.onLoginError).not.toHaveBeenCalled();
          expect(authConfig.login.onError).not.toHaveBeenCalled();
          expect(mockLogError).toHaveBeenCalledWith('Error in onAfterLogin hook:', {
            error: expect.any(Error),
          });
          expect(mockLogError).toHaveBeenCalledWith('Error in login.onSuccess hook:', {
            error: expect.any(Error),
          });
          expect(mockCaptureError).not.toHaveBeenCalled();
        } finally {
          consoleErrorSpy.mockRestore();
        }
      });

      test('a failing login error hook does not replace the real OAuth login error', async () => {
        const existingUser = { _id: new ObjectId(), handle: 'demo', status: 'active' };
        mockUsersFindOne.mockResolvedValueOnce(existingUser as never);
        const updateError = new Error('updateOne failed');
        mockUsersUpdateOne.mockRejectedValueOnce(updateError as never);
        authConfig.login.onError.mockImplementationOnce(() => {
          throw new Error('analytics down');
        });
        authConfig.onLoginError.mockRejectedValueOnce(new Error('async analytics down'));
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        try {
          await expect(
            moduleExports.handleOAuthUserAuthentication(req, res, {
              id: 'provider-id',
              email: 'user@example.com',
              emailVerified: true,
              providerName: 'google',
              firstName: 'New',
            })
          ).rejects.toThrow('updateOne failed');
          await new Promise((resolve) => setImmediate(resolve));

          expect(authConfig.onLoginError).toHaveBeenCalledWith(
            expect.objectContaining({ error: updateError })
          );
          expect(mockLogError).toHaveBeenCalledWith('Error in login.onError hook:', {
            error: expect.any(Error),
          });
          expect(mockLogError).toHaveBeenCalledWith('Error in onLoginError hook:', {
            error: expect.any(Error),
          });
          expect(mockCaptureError).not.toHaveBeenCalled();
        } finally {
          consoleErrorSpy.mockRestore();
        }
      });

      test('backfills all missing profile fields for existing user', async () => {
        const existingUser = { _id: new ObjectId(), handle: 'demo', status: 'active' };
        mockUsersFindOne.mockResolvedValueOnce(existingUser as never);
        mockUsersUpdateOne.mockResolvedValueOnce({} as never);
        const userData = {
          id: 'provider-id',
          email: 'user@example.com',
          emailVerified: true,
          providerName: 'google' as const,
          firstName: 'John',
          lastName: 'Doe',
          avatarUrl: 'https://pic.com',
        };

        await moduleExports.handleOAuthUserAuthentication(req, res, userData);

        expect(mockUsersUpdateOne).toHaveBeenCalledWith(
          { _id: existingUser._id },
          { $set: { firstName: 'John', lastName: 'Doe', avatarUrl: 'https://pic.com' } }
        );

        const mergedUser = {
          ...existingUser,
          firstName: 'John',
          lastName: 'Doe',
          avatarUrl: 'https://pic.com',
        };
        expect(authConfig.onAfterLogin).toHaveBeenCalledWith(
          expect.objectContaining({ user: mergedUser })
        );
        expect(authConfig.login.onSuccess).toHaveBeenCalledWith(mergedUser);
      });

      test('backfills only missing profile fields, skips already-present ones', async () => {
        const existingUser = {
          _id: new ObjectId(),
          handle: 'demo',
          status: 'active',
          firstName: 'Already',
        };
        mockUsersFindOne.mockResolvedValueOnce(existingUser as never);
        mockUsersUpdateOne.mockResolvedValueOnce({} as never);
        const userData = {
          id: 'provider-id',
          email: 'user@example.com',
          emailVerified: true,
          providerName: 'github' as const,
          firstName: 'Ignored',
          lastName: 'Doe',
          avatarUrl: 'https://pic.com',
        };

        await moduleExports.handleOAuthUserAuthentication(req, res, userData);

        expect(mockUsersUpdateOne).toHaveBeenCalledWith(
          { _id: existingUser._id },
          { $set: { lastName: 'Doe', avatarUrl: 'https://pic.com' } }
        );

        const mergedUser = { ...existingUser, lastName: 'Doe', avatarUrl: 'https://pic.com' };
        expect(authConfig.onAfterLogin).toHaveBeenCalledWith(
          expect.objectContaining({ user: mergedUser })
        );
        expect(authConfig.login.onSuccess).toHaveBeenCalledWith(mergedUser);
      });

      test('rejects login for existing linked user if account is disabled', async () => {
        const disabledUser = { _id: new ObjectId(), handle: 'demo', status: 'disabled' };
        mockUsersFindOne.mockResolvedValueOnce(disabledUser as never);
        const userData = {
          id: 'provider-id',
          email: 'user@example.com',
          emailVerified: true,
          providerName: 'google' as const,
        };

        await moduleExports.handleOAuthUserAuthentication(req, res, userData);

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
          error: 'User account is not active.',
        });
        expect(mockStartUserSession).not.toHaveBeenCalled();
      });

      test('rejects login for existing linked user if account is deleted', async () => {
        const deletedUser = { _id: new ObjectId(), handle: 'demo', status: 'deleted' };
        mockUsersFindOne.mockResolvedValueOnce(deletedUser as never);
        const userData = {
          id: 'provider-id',
          email: 'user@example.com',
          emailVerified: true,
          providerName: 'google' as const,
        };

        await moduleExports.handleOAuthUserAuthentication(req, res, userData);

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
          error: 'User account is not active.',
        });
        expect(mockStartUserSession).not.toHaveBeenCalled();
      });
    });

    describe('onBeforeLogin', () => {
      const userData = {
        id: 'provider-id',
        email: 'user@example.com',
        emailVerified: true,
        providerName: 'google' as const,
      };
      const linkedUser = {
        _id: new ObjectId(),
        handle: 'demo',
        status: 'active',
        firstName: 'Existing',
        lastName: 'User',
        avatarUrl: 'https://existing-pic.com',
      };

      test('runs with the linked user before the session is created', async () => {
        const onBeforeLogin = vi.fn().mockResolvedValue(undefined);
        mockGetAuthConfig.mockReturnValue({ ...authConfig, onBeforeLogin });
        mockUsersFindOne.mockResolvedValueOnce(linkedUser as never);

        await moduleExports.handleOAuthUserAuthentication(req, res, userData);

        expect(onBeforeLogin).toHaveBeenCalledWith({
          provider: 'google',
          user: linkedUser,
          connectionInfo: { ip: '1.1.1.1' },
        });
        expect(onBeforeLogin.mock.invocationCallOrder[0]).toBeLessThan(
          mockStartUserSession.mock.invocationCallOrder[0]
        );
      });

      test('a rejecting hook creates no session and reports the message', async () => {
        const rejection = new ValidationError('Use your company SSO to sign in');
        const onBeforeLogin = vi.fn().mockRejectedValue(rejection);
        mockGetAuthConfig.mockReturnValue({ ...authConfig, onBeforeLogin });
        mockUsersFindOne.mockResolvedValueOnce({ ...linkedUser, firstName: undefined } as never);

        await moduleExports.handleOAuthUserAuthentication(req, res, {
          ...userData,
          firstName: 'New',
        });

        expect(mockStartUserSession).not.toHaveBeenCalled();
        // Vetoed before the profile backfill, so nothing is written.
        expect(mockUsersUpdateOne).not.toHaveBeenCalled();
        expect(authConfig.onAfterLogin).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({ error: 'Use your company SSO to sign in' });
        expect(authConfig.onLoginError).toHaveBeenCalledTimes(1);
        expect(authConfig.onLoginError).toHaveBeenCalledWith(
          expect.objectContaining({ provider: 'google', error: rejection })
        );
        expect(authConfig.login.onError).toHaveBeenCalledWith(rejection);
      });

      // A native login is checked when the app redeems its code, where the
      // session is created; running it here too would fire the hook twice.
      test('is left to code redemption on a mobile login', async () => {
        const onBeforeLogin = vi
          .fn()
          .mockRejectedValue(new ValidationError('Use your company SSO to sign in'));
        mockGetAuthConfig.mockReturnValue({ ...authConfig, onBeforeLogin });
        mockUsersFindOne.mockResolvedValueOnce(linkedUser as never);
        const mobileRes = { ...res, set: vi.fn() } as unknown as Response;

        await moduleExports.handleOAuthUserAuthentication(req, mobileRes, userData, {
          platform: 'mobile',
          redirectUri: 'myapp://auth',
          codeChallenge: 'challenge',
        });

        expect(onBeforeLogin).not.toHaveBeenCalled();
        expect(mockIssueOAuthExchangeCode).toHaveBeenCalled();
        expect(authConfig.onLoginError).not.toHaveBeenCalled();
      });

      test('an unexpected hook failure blocks the login and propagates to the callback', async () => {
        const failure = new Error('connect ECONNREFUSED 10.0.0.5:27017');
        const onBeforeLogin = vi.fn().mockRejectedValue(failure);
        mockGetAuthConfig.mockReturnValue({ ...authConfig, onBeforeLogin });
        mockUsersFindOne.mockResolvedValueOnce(linkedUser as never);

        await expect(moduleExports.handleOAuthUserAuthentication(req, res, userData)).rejects.toBe(
          failure
        );

        expect(mockStartUserSession).not.toHaveBeenCalled();
        expect(res.json).not.toHaveBeenCalled();
        // Reported by the veto helper alone, not again by the caller's catch.
        expect(authConfig.onLoginError).toHaveBeenCalledTimes(1);
        expect(authConfig.onLoginError).toHaveBeenCalledWith(
          expect.objectContaining({ provider: 'google', error: failure })
        );
        expect(authConfig.login.onError).toHaveBeenCalledTimes(1);
      });

      test('a rejecting hook stops an auto-link before the provider is linked', async () => {
        const existingUser = {
          _id: new ObjectId(),
          handle: 'user',
          status: 'active',
          emails: [{ address: 'user@example.com', verified: true }],
        };
        const onBeforeLogin = vi
          .fn()
          .mockRejectedValue(new ValidationError('Use your company SSO to sign in'));
        mockGetAuthConfig.mockReturnValue({
          ...authConfig,
          oauthAccountLinking: 'auto',
          onBeforeLogin,
        });
        mockUsersFindOne
          .mockResolvedValueOnce(null as never)
          .mockResolvedValueOnce(existingUser as never);

        await moduleExports.handleOAuthUserAuthentication(req, res, userData);

        expect(onBeforeLogin).toHaveBeenCalledWith({
          provider: 'google',
          user: existingUser,
          connectionInfo: { ip: '1.1.1.1' },
        });
        expect(mockUsersUpdateOne).not.toHaveBeenCalled();
        expect(mockStartUserSession).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith({ error: 'Use your company SSO to sign in' });
        expect(authConfig.onLoginError).toHaveBeenCalledTimes(1);
      });

      test('is not called for a new account', async () => {
        const onBeforeLogin = vi.fn();
        mockGetAuthConfig.mockReturnValue({ ...authConfig, onBeforeLogin });
        mockUsersFindOne.mockResolvedValueOnce(null as never).mockResolvedValueOnce(null as never);
        mockUsersInsertOne.mockResolvedValue({ insertedId: new ObjectId() } as never);

        await moduleExports.handleOAuthUserAuthentication(req, res, userData);

        expect(mockUsersInsertOne).toHaveBeenCalled();
        expect(onBeforeLogin).not.toHaveBeenCalled();
      });

      test('is not called for an inactive account', async () => {
        const onBeforeLogin = vi.fn();
        mockGetAuthConfig.mockReturnValue({ ...authConfig, onBeforeLogin });
        mockUsersFindOne.mockResolvedValueOnce({ ...linkedUser, status: 'disabled' } as never);

        await moduleExports.handleOAuthUserAuthentication(req, res, userData);

        expect(onBeforeLogin).not.toHaveBeenCalled();
      });

      test('sends account_inactive and skips after-login hooks when startUserSession throws InactiveUserError', async () => {
        mockGetAuthConfig.mockReturnValue({ ...authConfig, oauthErrorRedirectUrl: '/auth/error' });
        mockGetConfig.mockReturnValue('https://example.com');
        mockUsersFindOne.mockResolvedValueOnce(linkedUser as never);
        mockStartUserSession.mockRejectedValueOnce(new InactiveUserError());
        const redirectRes = { ...res, set: vi.fn() } as unknown as Response;

        await moduleExports.handleOAuthUserAuthentication(req, redirectRes, userData);

        expect(redirectRes.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
        expect(redirectRes.redirect).toHaveBeenCalledWith(
          'https://example.com/auth/error?error=User+account+is+not+active.&errorCode=account_inactive'
        );
        expect(authConfig.onAfterLogin).not.toHaveBeenCalled();
        expect(authConfig.login.onSuccess).not.toHaveBeenCalled();
      });

      test('sends account_inactive and skips after-login hooks on auto-linking when startUserSession throws InactiveUserError', async () => {
        const existingUser = {
          _id: new ObjectId(),
          handle: 'user',
          status: 'active',
          emails: [{ address: 'user@example.com', verified: true }],
        };
        mockGetAuthConfig.mockReturnValue({
          ...authConfig,
          oauthAccountLinking: 'auto',
        });
        mockUsersFindOne
          .mockResolvedValueOnce(null as never)
          .mockResolvedValueOnce(existingUser as never);
        mockUsersUpdateOne.mockResolvedValueOnce({ matchedCount: 1 } as never);
        mockStartUserSession.mockRejectedValueOnce(new InactiveUserError());

        await moduleExports.handleOAuthUserAuthentication(req, res, userData);

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({ error: 'User account is not active.' });
        expect(authConfig.onAfterLogin).not.toHaveBeenCalled();
        expect(authConfig.login.onSuccess).not.toHaveBeenCalled();
      });
    });

    describe('Flow: Missing Data Validation', () => {
      test('returns error when provider does not supply email', async () => {
        mockUsersFindOne.mockResolvedValueOnce(null as never);

        await moduleExports.handleOAuthUserAuthentication(req, res, {
          id: 'provider-id',
          email: '' as never,
          emailVerified: false,
          providerName: 'google',
        });

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
          error: 'Email address is required for google authentication.',
        });
      });

      test('email lookup errors trigger signup error callbacks', async () => {
        const lookupError = new Error('email lookup failed');
        mockUsersFindOne
          .mockResolvedValueOnce(null as never)
          .mockRejectedValueOnce(lookupError as never);

        await expect(
          moduleExports.handleOAuthUserAuthentication(req, res, {
            id: 'provider-id',
            email: 'user@example.com',
            emailVerified: true,
            providerName: 'google',
          })
        ).rejects.toThrow('email lookup failed');

        expect(authConfig.onSignupError).toHaveBeenCalledWith(
          expect.objectContaining({ error: lookupError, provider: 'google' })
        );
        expect(authConfig.signup.onError).toHaveBeenCalledWith(lookupError);
        expect(authConfig.onLoginError).not.toHaveBeenCalled();
        expect(authConfig.login.onError).not.toHaveBeenCalled();
        expect(mockUsersInsertOne).not.toHaveBeenCalled();
      });

      test('a throwing signup error hook does not replace the real error', async () => {
        const lookupError = new Error('email lookup failed');
        mockUsersFindOne
          .mockResolvedValueOnce(null as never)
          .mockRejectedValueOnce(lookupError as never);
        authConfig.onSignupError.mockImplementationOnce(() => {
          throw new Error('analytics down');
        });
        authConfig.signup.onError.mockRejectedValueOnce(new Error('async analytics down'));
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        try {
          await expect(
            moduleExports.handleOAuthUserAuthentication(req, res, {
              id: 'provider-id',
              email: 'user@example.com',
              emailVerified: true,
              providerName: 'google',
            })
          ).rejects.toThrow('email lookup failed');
          await new Promise((resolve) => setImmediate(resolve));

          expect(authConfig.signup.onError).toHaveBeenCalledWith(lookupError);
          expect(mockLogError).toHaveBeenCalledWith('Error in onSignupError hook:', {
            error: expect.any(Error),
          });
          expect(mockLogError).toHaveBeenCalledWith('Error in signup.onError hook:', {
            error: expect.any(Error),
          });
          expect(mockCaptureError).not.toHaveBeenCalled();
        } finally {
          consoleErrorSpy.mockRestore();
        }
      });
    });

    describe('Flow: Existing Email Account / Auto-linking', () => {
      test('prevents signup when email already exists (default manual mode)', async () => {
        mockUsersFindOne.mockResolvedValueOnce(null as never).mockResolvedValueOnce({
          _id: new ObjectId(),
          status: 'active',
        } as never);

        await moduleExports.handleOAuthUserAuthentication(req, res, {
          id: 'provider-id',
          email: 'user@example.com',
          emailVerified: true,
          providerName: 'github',
        });

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
          error: 'User with this email already exists. Please log in instead.',
        });
        expect(mockUsersUpdateOne).not.toHaveBeenCalled();
      });

      test('rejects OAuth for disabled user accounts in default manual mode', async () => {
        mockUsersFindOne.mockResolvedValueOnce(null as never).mockResolvedValueOnce({
          _id: new ObjectId(),
          status: 'disabled',
        } as never);

        await moduleExports.handleOAuthUserAuthentication(req, res, {
          id: 'google-id',
          email: 'user@example.com',
          emailVerified: true,
          providerName: 'google',
        });

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
          error: 'User with this email already exists. Please log in instead.',
        });
        expect(mockUsersUpdateOne).not.toHaveBeenCalled();
        expect(mockStartUserSession).not.toHaveBeenCalled();
      });

      test('rejects auto-link for disabled user accounts', async () => {
        mockUsersFindOne.mockResolvedValueOnce(null as never).mockResolvedValueOnce({
          _id: new ObjectId(),
          status: 'disabled',
          emails: [{ address: 'user@example.com', verified: true }],
        } as never);

        mockGetAuthConfig.mockReturnValue({
          ...authConfig,
          oauthAccountLinking: 'auto',
        });

        await moduleExports.handleOAuthUserAuthentication(req, res, {
          id: 'google-id',
          email: 'user@example.com',
          emailVerified: true,
          providerName: 'google',
        });

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
          error: 'User account is not active.',
        });
        expect(mockUsersUpdateOne).not.toHaveBeenCalled();
        expect(mockStartUserSession).not.toHaveBeenCalled();
      });

      test('auto-links OAuth provider when oauthAccountLinking is auto and email is verified', async () => {
        const existingUser = {
          _id: new ObjectId(),
          handle: 'user@example.com',
          status: 'active',
          emails: [{ address: 'user@example.com', verified: true }],
        };
        const updatedUser = { ...existingUser, authMethods: { google: { id: 'google-id' } } };
        mockUsersFindOne
          .mockResolvedValueOnce(null as never)
          .mockResolvedValueOnce(existingUser as never);
        mockUsersUpdateOne.mockResolvedValue({ matchedCount: 1 } as never);
        mockStartUserSession.mockResolvedValue({ authToken: 'tok' } as never);

        mockGetAuthConfig.mockReturnValue({
          ...authConfig,
          oauthAccountLinking: 'auto',
        });

        await moduleExports.handleOAuthUserAuthentication(req, res, {
          id: 'google-id',
          email: 'user@example.com',
          emailVerified: true,
          providerName: 'google',
        });

        expect(mockUsersUpdateOne).toHaveBeenCalledWith(
          {
            _id: existingUser._id,
            status: { $nin: ['deleted', 'disabled'] },
            $or: [
              { 'authMethods.google.id': { $exists: false } },
              { 'authMethods.google.id': 'google-id' },
            ],
          },
          { $set: { 'authMethods.google.id': 'google-id' } }
        );
        expect(mockStartUserSession).toHaveBeenCalledWith('token', existingUser._id);
        expect(authConfig.onAfterLogin).toHaveBeenCalledWith(
          expect.objectContaining({
            user: updatedUser,
            provider: 'google',
            session: { authToken: 'tok' },
          })
        );
        expect(authConfig.login.onSuccess).toHaveBeenCalledWith(updatedUser);
      });

      test('a failing login hook does not fail an auto-link login', async () => {
        const existingUser = {
          _id: new ObjectId(),
          handle: 'user@example.com',
          status: 'active',
          emails: [{ address: 'user@example.com', verified: true }],
        };
        mockUsersFindOne
          .mockResolvedValueOnce(null as never)
          .mockResolvedValueOnce(existingUser as never);
        mockUsersUpdateOne.mockResolvedValue({ matchedCount: 1 } as never);
        mockGetAuthConfig.mockReturnValue({ ...authConfig, oauthAccountLinking: 'auto' });
        authConfig.onAfterLogin.mockImplementationOnce(() => {
          throw new Error('analytics down');
        });
        authConfig.login.onSuccess.mockRejectedValueOnce(new Error('async analytics down'));
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        try {
          await moduleExports.handleOAuthUserAuthentication(req, res, {
            id: 'google-id',
            email: 'user@example.com',
            emailVerified: true,
            providerName: 'google',
          });
          await new Promise((resolve) => setImmediate(resolve));

          expect(res.redirect).toHaveBeenCalledWith('/');
          expect(res.status).not.toHaveBeenCalled();
          expect(authConfig.onLoginError).not.toHaveBeenCalled();
          expect(authConfig.login.onError).not.toHaveBeenCalled();
          expect(mockLogError).toHaveBeenCalledWith('Error in onAfterLogin hook:', {
            error: expect.any(Error),
          });
          expect(mockLogError).toHaveBeenCalledWith('Error in login.onSuccess hook:', {
            error: expect.any(Error),
          });
          expect(mockCaptureError).not.toHaveBeenCalled();
        } finally {
          consoleErrorSpy.mockRestore();
        }
      });

      test('backfills missing profile fields for existing user auto-linking', async () => {
        const existingUser = {
          _id: new ObjectId(),
          handle: 'user@example.com',
          status: 'active',
          emails: [{ address: 'user@example.com', verified: true }],
        };
        const updatedUser = {
          ...existingUser,
          firstName: 'New',
          lastName: 'User',
          avatarUrl: 'pic-url',
          authMethods: { google: { id: 'google-id' } },
        };
        mockUsersFindOne
          .mockResolvedValueOnce(null as never)
          .mockResolvedValueOnce(existingUser as never);
        mockUsersUpdateOne.mockResolvedValue({ matchedCount: 1 } as never);
        mockStartUserSession.mockResolvedValue({ authToken: 'tok' } as never);

        mockGetAuthConfig.mockReturnValue({
          ...authConfig,
          oauthAccountLinking: 'auto',
        });

        await moduleExports.handleOAuthUserAuthentication(req, res, {
          id: 'google-id',
          email: 'user@example.com',
          emailVerified: true,
          providerName: 'google',
          firstName: 'New',
          lastName: 'User',
          avatarUrl: 'pic-url',
        });

        expect(mockUsersUpdateOne).toHaveBeenCalledWith(expect.anything(), {
          $set: {
            'authMethods.google.id': 'google-id',
            firstName: 'New',
            lastName: 'User',
            avatarUrl: 'pic-url',
          },
        });
        expect(authConfig.onAfterLogin).toHaveBeenCalledWith(
          expect.objectContaining({ user: updatedUser, provider: 'google' })
        );
      });

      test('proceeds to login if concurrent request already linked the same provider ID', async () => {
        const existingUser = {
          _id: new ObjectId(),
          handle: 'user@example.com',
          status: 'active',
          emails: [{ address: 'user@example.com', verified: true }],
        };
        const updatedUser = { ...existingUser, authMethods: { google: { id: 'google-id' } } };
        mockUsersFindOne
          .mockResolvedValueOnce(null as never) // provider ID lookup
          .mockResolvedValueOnce(existingUser as never); // email lookup
        mockUsersUpdateOne.mockResolvedValue({ matchedCount: 1 } as never); // update succeeds via $or
        mockStartUserSession.mockResolvedValue({ authToken: 'tok' } as never);

        mockGetAuthConfig.mockReturnValue({
          ...authConfig,
          oauthAccountLinking: 'auto',
        });

        await moduleExports.handleOAuthUserAuthentication(req, res, {
          id: 'google-id',
          email: 'user@example.com',
          emailVerified: true,
          providerName: 'google',
        });

        expect(mockUsersUpdateOne).toHaveBeenCalled();
        expect(mockStartUserSession).toHaveBeenCalledWith('token', existingUser._id);
        expect(authConfig.onAfterLogin).toHaveBeenCalledWith(
          expect.objectContaining({
            user: updatedUser,
            provider: 'google',
            session: { authToken: 'tok' },
          })
        );
        expect(authConfig.login.onSuccess).toHaveBeenCalledWith(updatedUser);
      });

      test('rejects auto-link if update fails completely (e.g., user deleted/disabled or different provider ID linked concurrently)', async () => {
        const existingUser = {
          _id: new ObjectId(),
          handle: 'user@example.com',
          status: 'active',
          emails: [{ address: 'user@example.com', verified: true }],
        };
        mockUsersFindOne
          .mockResolvedValueOnce(null as never) // provider ID lookup
          .mockResolvedValueOnce(existingUser as never); // email lookup

        mockUsersUpdateOne.mockResolvedValue({ matchedCount: 0 } as never);

        mockGetAuthConfig.mockReturnValue({
          ...authConfig,
          oauthAccountLinking: 'auto',
        });

        await moduleExports.handleOAuthUserAuthentication(req, res, {
          id: 'google-id',
          email: 'user@example.com',
          emailVerified: true,
          providerName: 'google',
        });

        expect(mockUsersUpdateOne).toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
          error: 'User with this email already exists. Please log in instead.',
        });
        expect(mockStartUserSession).not.toHaveBeenCalled();
      });

      test('rejects auto-link when oauthAccountLinking is auto but email is NOT verified', async () => {
        const existingUser = {
          _id: new ObjectId(),
          handle: 'user@example.com',
          status: 'active',
          emails: [{ address: 'user@example.com', verified: true }],
        };
        mockUsersFindOne
          .mockResolvedValueOnce(null as never)
          .mockResolvedValueOnce(existingUser as never);

        mockGetAuthConfig.mockReturnValue({
          ...authConfig,
          oauthAccountLinking: 'auto',
        });

        await moduleExports.handleOAuthUserAuthentication(req, res, {
          id: 'google-id',
          email: 'user@example.com',
          emailVerified: false,
          providerName: 'google',
        });

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
          error: 'User with this email already exists. Please log in instead.',
        });
        expect(mockUsersUpdateOne).not.toHaveBeenCalled();
        expect(mockStartUserSession).not.toHaveBeenCalled();
      });

      test('rejects auto-link when provider email is verified but local email is unverified', async () => {
        const existingUser = {
          _id: new ObjectId(),
          handle: 'user@example.com',
          status: 'active',
          emails: [{ address: 'user@example.com', verified: false }],
        };
        mockUsersFindOne
          .mockResolvedValueOnce(null as never) // provider ID lookup
          .mockResolvedValueOnce(existingUser as never); // email lookup

        mockGetAuthConfig.mockReturnValue({
          ...authConfig,
          oauthAccountLinking: 'auto',
        });

        await moduleExports.handleOAuthUserAuthentication(req, res, {
          id: 'google-id',
          email: 'user@example.com',
          emailVerified: true,
          providerName: 'google',
        });

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
          error: 'User with this email already exists. Please log in instead.',
        });
        expect(mockUsersUpdateOne).not.toHaveBeenCalled();
        expect(mockStartUserSession).not.toHaveBeenCalled();
      });

      test('auto-link errors trigger login error callbacks, not signup', async () => {
        const existingUser = {
          _id: new ObjectId(),
          handle: 'user@example.com',
          status: 'active',
          emails: [{ address: 'user@example.com', verified: true }],
        };
        mockUsersFindOne
          .mockResolvedValueOnce(null as never)
          .mockResolvedValueOnce(existingUser as never);
        const updateError = new Error('updateOne failed');
        mockUsersUpdateOne.mockRejectedValueOnce(updateError as never);

        mockGetAuthConfig.mockReturnValue({
          ...authConfig,
          oauthAccountLinking: 'auto',
        });

        await expect(
          moduleExports.handleOAuthUserAuthentication(req, res, {
            id: 'google-id',
            email: 'user@example.com',
            emailVerified: true,
            providerName: 'google',
          })
        ).rejects.toThrow('updateOne failed');

        // Should trigger login error callbacks
        expect(authConfig.login.onError).toHaveBeenCalledWith(updateError);
        expect(authConfig.onLoginError).toHaveBeenCalledWith(
          expect.objectContaining({ error: updateError, provider: 'google' })
        );

        // Should NOT trigger signup error callbacks
        expect(authConfig.signup.onError).not.toHaveBeenCalled();
        expect(authConfig.onSignupError).not.toHaveBeenCalled();
      });

      test('a failing login error hook does not replace the real auto-link error', async () => {
        const existingUser = {
          _id: new ObjectId(),
          handle: 'user@example.com',
          status: 'active',
          emails: [{ address: 'user@example.com', verified: true }],
        };
        mockUsersFindOne
          .mockResolvedValueOnce(null as never)
          .mockResolvedValueOnce(existingUser as never);
        const updateError = new Error('updateOne failed');
        mockUsersUpdateOne.mockRejectedValueOnce(updateError as never);
        mockGetAuthConfig.mockReturnValue({ ...authConfig, oauthAccountLinking: 'auto' });
        authConfig.login.onError.mockImplementationOnce(() => {
          throw new Error('analytics down');
        });
        authConfig.onLoginError.mockRejectedValueOnce(new Error('async analytics down'));
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        try {
          await expect(
            moduleExports.handleOAuthUserAuthentication(req, res, {
              id: 'google-id',
              email: 'user@example.com',
              emailVerified: true,
              providerName: 'google',
            })
          ).rejects.toThrow('updateOne failed');
          await new Promise((resolve) => setImmediate(resolve));

          expect(authConfig.onLoginError).toHaveBeenCalledWith(
            expect.objectContaining({ error: updateError })
          );
          expect(mockLogError).toHaveBeenCalledWith('Error in login.onError hook:', {
            error: expect.any(Error),
          });
          expect(mockLogError).toHaveBeenCalledWith('Error in onLoginError hook:', {
            error: expect.any(Error),
          });
          expect(mockCaptureError).not.toHaveBeenCalled();
        } finally {
          consoleErrorSpy.mockRestore();
        }
      });
    });

    describe('Flow: Brand New User', () => {
      test('rejects new user signup when provider email is unverified', async () => {
        mockUsersFindOne.mockResolvedValueOnce(null as never).mockResolvedValueOnce(null as never);
        const onBeforeSignup = vi.fn();
        mockGetAuthConfig.mockReturnValue({ ...authConfig, onBeforeSignup });

        await moduleExports.handleOAuthUserAuthentication(req, res, {
          id: 'google-id',
          email: 'victim@company.com',
          emailVerified: false,
          providerName: 'google',
        });

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
          error: 'A verified email address is required for google signup.',
        });
        expect(mockUsersInsertOne).not.toHaveBeenCalled();
        expect(mockStartUserSession).not.toHaveBeenCalled();
        expect(onBeforeSignup).not.toHaveBeenCalled();
      });

      test('creates new user when no existing records found', async () => {
        mockUsersFindOne.mockResolvedValueOnce(null as never).mockResolvedValueOnce(null as never);
        const insertedId = new ObjectId();
        mockUsersInsertOne.mockResolvedValue({ insertedId } as never);
        const userDocument = { _id: insertedId, handle: 'user' };
        mockUsersFindOne.mockResolvedValueOnce(userDocument as never);
        const preSignupSession = { authToken: 'anon-tok', userId: null, expiresAt: new Date() };
        const newSession = {
          authToken: 'new-signup-tok',
          userId: insertedId,
          expiresAt: new Date(),
        };
        mockGetCallContext.mockResolvedValueOnce({
          session: preSignupSession,
          connectionInfo: { ip: '1.1.1.1' },
        } as never);
        mockStartUserSession.mockResolvedValueOnce(newSession as never);

        await moduleExports.handleOAuthUserAuthentication(req, res, {
          id: 'provider-id',
          email: 'user@example.com',
          emailVerified: true,
          providerName: 'google',
          firstName: 'New',
          lastName: 'User',
          avatarUrl: 'pic-url',
        });

        expect(mockResolveUniqueHandle).toHaveBeenCalledWith(undefined, 'user@example.com');
        expect(mockUsersInsertOne).toHaveBeenCalledWith(
          expect.objectContaining({
            handle: 'user',
            authMethods: {
              google: { id: 'provider-id' },
            },
            firstName: 'New',
            lastName: 'User',
            avatarUrl: 'pic-url',
          })
        );
        expect(mockStartUserSession).toHaveBeenCalledWith('anon-tok', insertedId);
        expect(authConfig.onAfterSignup).toHaveBeenCalledWith(
          expect.objectContaining({ user: userDocument, session: newSession })
        );
        expect(authConfig.signup.onSuccess).toHaveBeenCalledWith(userDocument);
      });

      test('a failing signup hook does not fail the OAuth signup', async () => {
        mockUsersFindOne.mockResolvedValueOnce(null as never).mockResolvedValueOnce(null as never);
        const insertedId = new ObjectId();
        mockUsersInsertOne.mockResolvedValue({ insertedId } as never);
        mockUsersFindOne.mockResolvedValueOnce({ _id: insertedId, handle: 'user' } as never);
        authConfig.onAfterSignup.mockImplementationOnce(() => {
          throw new Error('analytics down');
        });
        authConfig.signup.onSuccess.mockRejectedValueOnce(new Error('async analytics down'));
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        try {
          await moduleExports.handleOAuthUserAuthentication(req, res, {
            id: 'provider-id',
            email: 'user@example.com',
            emailVerified: true,
            providerName: 'google',
          });
          await new Promise((resolve) => setImmediate(resolve));

          expect(res.redirect).toHaveBeenCalledWith('/');
          expect(res.status).not.toHaveBeenCalled();
          expect(authConfig.onSignupError).not.toHaveBeenCalled();
          expect(authConfig.signup.onError).not.toHaveBeenCalled();
          expect(mockLogError).toHaveBeenCalledWith('Error in onAfterSignup hook:', {
            error: expect.any(Error),
          });
          expect(mockLogError).toHaveBeenCalledWith('Error in signup.onSuccess hook:', {
            error: expect.any(Error),
          });
          expect(mockCaptureError).not.toHaveBeenCalled();
        } finally {
          consoleErrorSpy.mockRestore();
        }
      });

      const newUserData = {
        id: 'provider-id',
        email: 'New.User@Example.com',
        emailVerified: true,
        providerName: 'google' as const,
        firstName: 'New',
        lastName: 'User',
      };

      test('calls onBeforeSignup with the lowercased email before creating the user', async () => {
        const onBeforeSignup = vi.fn().mockResolvedValue(undefined);
        mockGetAuthConfig.mockReturnValue({ ...authConfig, onBeforeSignup });
        mockUsersFindOne.mockResolvedValueOnce(null as never).mockResolvedValueOnce(null as never);
        mockUsersInsertOne.mockResolvedValue({ insertedId: new ObjectId() } as never);
        mockUsersFindOne.mockResolvedValueOnce(null as never);

        await moduleExports.handleOAuthUserAuthentication(req, res, newUserData);

        expect(onBeforeSignup).toHaveBeenCalledWith({
          email: 'new.user@example.com',
          emailVerified: true,
          firstName: 'New',
          lastName: 'User',
          provider: 'google',
          connectionInfo: { ip: '1.1.1.1' },
        });
        expect(onBeforeSignup.mock.invocationCallOrder[0]).toBeLessThan(
          mockUsersInsertOne.mock.invocationCallOrder[0]
        );
      });

      test('a rejecting onBeforeSignup creates no user or session and reports the message', async () => {
        const rejection = new ValidationError('Signups are invite-only');
        const onBeforeSignup = vi.fn().mockRejectedValue(rejection);
        mockGetAuthConfig.mockReturnValue({ ...authConfig, onBeforeSignup });
        mockUsersFindOne.mockResolvedValueOnce(null as never).mockResolvedValueOnce(null as never);

        await moduleExports.handleOAuthUserAuthentication(req, res, newUserData);

        expect(mockUsersInsertOne).not.toHaveBeenCalled();
        expect(mockStartUserSession).not.toHaveBeenCalled();
        expect(authConfig.onAfterSignup).not.toHaveBeenCalled();
        // The error's own status, as a method call would answer with.
        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({ error: 'Signups are invite-only' });
        expect(authConfig.onSignupError).toHaveBeenCalledWith(
          expect.objectContaining({ provider: 'google', error: rejection })
        );
        expect(authConfig.signup.onError).toHaveBeenCalledWith(rejection);
      });

      test('a rejecting onBeforeSignup answers with the status of the thrown error', async () => {
        class ForbiddenError extends ModelenceError {
          status = 403;
        }
        const onBeforeSignup = vi.fn().mockRejectedValue(new ForbiddenError('Domain not allowed'));
        mockGetAuthConfig.mockReturnValue({ ...authConfig, onBeforeSignup });
        mockUsersFindOne.mockResolvedValueOnce(null as never).mockResolvedValueOnce(null as never);

        await moduleExports.handleOAuthUserAuthentication(req, res, newUserData);

        expect(mockUsersInsertOne).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith({ error: 'Domain not allowed' });
      });

      test('a rejecting onBeforeSignup reaches a mobile app as signup_rejected', async () => {
        const onBeforeSignup = vi
          .fn()
          .mockRejectedValue(new ValidationError('Signups are invite-only'));
        mockGetAuthConfig.mockReturnValue({ ...authConfig, onBeforeSignup });
        mockUsersFindOne.mockResolvedValueOnce(null as never).mockResolvedValueOnce(null as never);
        const mobileRes = { ...res, set: vi.fn() } as unknown as Response;

        await moduleExports.handleOAuthUserAuthentication(req, mobileRes, newUserData, {
          platform: 'mobile',
          redirectUri: 'myapp://auth',
          codeChallenge: 'challenge',
        });

        const redirectUrl = new URL(
          vi.mocked(mobileRes.redirect).mock.calls[0][0] as unknown as string
        );
        expect(redirectUrl.searchParams.get('errorCode')).toBe('signup_rejected');
        expect(redirectUrl.searchParams.get('error')).toBe('Signups are invite-only');
        expect(mockIssueOAuthExchangeCode).not.toHaveBeenCalled();
      });

      test('an unexpected onBeforeSignup failure blocks the signup without exposing its message', async () => {
        const failure = new Error('connect ECONNREFUSED 10.0.0.5:27017');
        const onBeforeSignup = vi.fn().mockRejectedValue(failure);
        mockGetAuthConfig.mockReturnValue({ ...authConfig, onBeforeSignup });
        mockUsersFindOne.mockResolvedValueOnce(null as never).mockResolvedValueOnce(null as never);

        await expect(
          moduleExports.handleOAuthUserAuthentication(req, res, newUserData)
        ).rejects.toBe(failure);

        expect(mockUsersInsertOne).not.toHaveBeenCalled();
        expect(mockStartUserSession).not.toHaveBeenCalled();
        expect(res.json).not.toHaveBeenCalled();
        expect(authConfig.onSignupError).toHaveBeenCalledWith(
          expect.objectContaining({ provider: 'google', error: failure })
        );
      });

      test('does not call onBeforeSignup when the account already exists', async () => {
        const onBeforeSignup = vi.fn();
        mockGetAuthConfig.mockReturnValue({ ...authConfig, onBeforeSignup });
        mockUsersFindOne.mockResolvedValueOnce({
          _id: new ObjectId(),
          status: 'active',
          emails: [{ address: newUserData.email, verified: true }],
        } as never);

        await moduleExports.handleOAuthUserAuthentication(req, res, newUserData);

        expect(onBeforeSignup).not.toHaveBeenCalled();
      });
    });
  });

  describe('handleOAuthProviderLink', () => {
    const linkAuthConfig = {
      ...authConfig,
      onAfterOAuthLink: vi.fn(),
      onOAuthLinkError: vi.fn(),
    };

    const userData = {
      id: 'google-provider-id',
      email: 'user@example.com',
      emailVerified: true,
      providerName: 'google' as const,
      firstName: 'John',
      lastName: 'Doe',
      avatarUrl: 'https://pic.com',
    };

    test('returns 401 when user is not signed in (no session userId)', async () => {
      mockGetCallContext.mockResolvedValue({
        session: { authToken: 'token', userId: null },
        connectionInfo: { ip: '1.1.1.1' },
      } as never);
      mockGetAuthConfig.mockReturnValue(linkAuthConfig);

      await moduleExports.handleOAuthProviderLink(req, res, userData);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({
        error: 'You must be signed in to link a provider.',
      });
      expect(mockUsersUpdateOne).not.toHaveBeenCalled();
    });

    test('returns 400 when provider is already linked to a different user', async () => {
      const currentUserId = new ObjectId();

      mockGetCallContext.mockResolvedValue({
        session: { authToken: 'token', userId: currentUserId },
        connectionInfo: { ip: '1.1.1.1' },
      } as never);
      mockGetAuthConfig.mockReturnValue(linkAuthConfig);

      const err = new MongoServerError({
        message: 'E11000 duplicate key error',
        code: 11000,
      });
      mockUsersUpdateOne.mockRejectedValueOnce(err as never);

      await moduleExports.handleOAuthProviderLink(req, res, userData);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'This google account is already linked to a different user.',
      });
      expect(linkAuthConfig.onOAuthLinkError).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'google',
          error: err,
        })
      );
    });

    test('returns 400 when user account is not active (update matches 0)', async () => {
      const currentUserId = new ObjectId();

      mockGetCallContext.mockResolvedValue({
        session: { authToken: 'token', userId: currentUserId },
        connectionInfo: { ip: '1.1.1.1' },
      } as never);
      mockGetAuthConfig.mockReturnValue(linkAuthConfig);

      // updateOne returns 0 matches
      mockUsersUpdateOne.mockResolvedValueOnce({ matchedCount: 0 } as never);
      // findOne returns disabled user
      mockUsersFindOne.mockResolvedValueOnce({
        _id: currentUserId,
        status: 'disabled',
      } as never);

      await moduleExports.handleOAuthProviderLink(req, res, userData);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'User account is not active.',
      });
      expect(linkAuthConfig.onOAuthLinkError).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'google',
          error: expect.objectContaining({ message: 'User account not found or not active' }),
        })
      );
    });

    test('returns 400 when user already has a different provider ID linked', async () => {
      const currentUserId = new ObjectId();

      mockGetCallContext.mockResolvedValue({
        session: { authToken: 'token', userId: currentUserId },
        connectionInfo: { ip: '1.1.1.1' },
      } as never);
      mockGetAuthConfig.mockReturnValue(linkAuthConfig);

      // updateOne returns 0 matches (because user already has a different ID for this provider)
      mockUsersUpdateOne.mockResolvedValueOnce({ matchedCount: 0 } as never);
      // findOne returns an active user
      mockUsersFindOne.mockResolvedValueOnce({
        _id: currentUserId,
        status: 'active',
        authMethods: {
          google: { id: 'different-google-id' },
        },
      } as never);

      await moduleExports.handleOAuthProviderLink(req, res, userData);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: `You have already linked a different google account.`,
      });
      expect(linkAuthConfig.onOAuthLinkError).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'google',
          error: expect.objectContaining({
            message: `User already has a different google account linked`,
          }),
        })
      );
    });

    test('returns fallback error when update matches 0 but provider state is unexpected', async () => {
      const currentUserId = new ObjectId();

      mockGetCallContext.mockResolvedValue({
        session: { authToken: 'token', userId: currentUserId },
        connectionInfo: { ip: '1.1.1.1' },
      } as never);

      mockGetAuthConfig.mockReturnValue(linkAuthConfig);

      // updateOne fails to match
      mockUsersUpdateOne.mockResolvedValueOnce({ matchedCount: 0 } as never);

      // user exists but provider field is malformed / unexpected
      mockUsersFindOne.mockResolvedValueOnce({
        _id: currentUserId,
        status: 'active',
        authMethods: {
          google: {}, // no id present → triggers fallback
        },
      } as never);

      await moduleExports.handleOAuthProviderLink(req, res, userData);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to link google account.',
      });

      expect(linkAuthConfig.onOAuthLinkError).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'google',
          error: expect.objectContaining({
            message: 'Unexpected OAuth linking state for google',
          }),
        })
      );
    });

    test('successfully links provider and calls onAfterOAuthLink hook', async () => {
      const currentUserId = new ObjectId();
      const updatedUser = {
        _id: currentUserId,
        handle: 'demo',
        status: 'active',
        authMethods: { google: { id: 'google-provider-id' } },
      };

      mockGetCallContext.mockResolvedValue({
        session: { authToken: 'token', userId: currentUserId },
        connectionInfo: { ip: '1.1.1.1' },
      } as never);
      mockGetAuthConfig.mockReturnValue(linkAuthConfig);

      // No initial findOne needed — the new code does updateOne first with $or guard
      // Update succeeds
      mockUsersUpdateOne.mockResolvedValueOnce({ matchedCount: 1 } as never);
      // Fetch updated user
      mockUsersFindOne.mockResolvedValueOnce(updatedUser as never);

      await moduleExports.handleOAuthProviderLink(req, res, userData);

      expect(mockUsersUpdateOne).toHaveBeenCalledWith(
        {
          _id: currentUserId,
          status: { $nin: ['deleted', 'disabled'] },
          $or: [
            { 'authMethods.google.id': { $exists: false } },
            { 'authMethods.google.id': 'google-provider-id' },
          ],
        },
        {
          $set: { 'authMethods.google.id': 'google-provider-id' },
        }
      );
      expect(linkAuthConfig.onAfterOAuthLink).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'google',
          user: updatedUser,
        })
      );
      // res.redirect sets 302 itself; asserting the redirect is the contract.
      expect(res.redirect).toHaveBeenCalledWith('/');
    });

    test('a rejecting onAfterOAuthLink hook is logged and the link still completes', async () => {
      const currentUserId = new ObjectId();
      mockGetCallContext.mockResolvedValue({
        session: { authToken: 'token', userId: currentUserId },
        connectionInfo: { ip: '1.1.1.1' },
      } as never);
      mockGetAuthConfig.mockReturnValue(linkAuthConfig);
      mockUsersUpdateOne.mockResolvedValueOnce({ matchedCount: 1 } as never);
      mockUsersFindOne.mockResolvedValueOnce({
        _id: currentUserId,
        handle: 'demo',
        status: 'active',
        authMethods: { google: { id: 'google-provider-id' } },
      } as never);
      linkAuthConfig.onAfterOAuthLink.mockRejectedValueOnce(new Error('analytics down'));
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        await moduleExports.handleOAuthProviderLink(req, res, userData);
        await new Promise((resolve) => setImmediate(resolve));

        expect(res.redirect).toHaveBeenCalledWith('/');
        expect(linkAuthConfig.onOAuthLinkError).not.toHaveBeenCalled();
        expect(mockLogError).toHaveBeenCalledWith('Error in onAfterOAuthLink hook:', {
          error: expect.any(Error),
        });
        expect(mockCaptureError).not.toHaveBeenCalled();
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });

    test('allows linking when provider is already linked to the SAME user', async () => {
      const currentUserId = new ObjectId();

      mockGetCallContext.mockResolvedValue({
        session: { authToken: 'token', userId: currentUserId },
        connectionInfo: { ip: '1.1.1.1' },
      } as never);
      mockGetAuthConfig.mockReturnValue(linkAuthConfig);

      // Provider already linked to THIS user — updateOne still matches
      // because the $or condition allows the same provider ID
      mockUsersUpdateOne.mockResolvedValueOnce({ matchedCount: 1 } as never);
      mockUsersFindOne.mockResolvedValueOnce({
        _id: currentUserId,
        handle: 'demo',
        authMethods: { google: { id: 'google-provider-id' } },
      } as never);

      await moduleExports.handleOAuthProviderLink(req, res, userData);

      // Should still proceed and update (idempotent)
      expect(mockUsersUpdateOne).toHaveBeenCalled();
      expect(res.redirect).toHaveBeenCalledWith('/');
    });

    test('does not crash if onOAuthLinkError throws', async () => {
      linkAuthConfig.onOAuthLinkError.mockImplementation(() => {
        throw new Error('hook failed');
      });

      const currentUserId = new ObjectId();

      mockGetCallContext.mockResolvedValue({
        session: { userId: currentUserId },
        connectionInfo: {},
      } as never);

      mockGetAuthConfig.mockReturnValue(linkAuthConfig);
      mockUsersUpdateOne.mockResolvedValueOnce({ matchedCount: 0 } as never);
      mockUsersFindOne.mockResolvedValueOnce(null as never);

      await moduleExports.handleOAuthProviderLink(req, res, userData);

      expect(linkAuthConfig.onOAuthLinkError).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(400);
    });

    test('calls onOAuthLinkError when an unexpected error occurs', async () => {
      const currentUserId = new ObjectId();
      const dbError = new Error('database connection lost');

      mockGetCallContext.mockResolvedValue({
        session: { authToken: 'token', userId: currentUserId },
        connectionInfo: { ip: '1.1.1.1' },
      } as never);
      mockGetAuthConfig.mockReturnValue(linkAuthConfig);

      // No initial findOne needed — updateOne with $or guard is first
      // Update throws
      mockUsersUpdateOne.mockRejectedValueOnce(dbError as never);

      await expect(moduleExports.handleOAuthProviderLink(req, res, userData)).rejects.toThrow(
        'database connection lost'
      );

      expect(linkAuthConfig.onOAuthLinkError).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'google',
          error: dbError,
        })
      );
    });
  });

  describe('errorCode reported to the app', () => {
    const mobileOutcome = {
      platform: 'mobile' as const,
      redirectUri: 'myapp://auth',
      codeChallenge: 'challenge',
    };

    const mobileRes = () =>
      ({
        ...res,
        set: vi.fn(),
        redirect: vi.fn(),
      }) as unknown as Response;

    const reportedErrorCode = (response: Response) => {
      const target = vi.mocked(response.redirect).mock.calls[0][0] as unknown as string;
      return new URL(target).searchParams.get('errorCode');
    };

    const providerUser = {
      id: 'google-id',
      email: 'user@example.com',
      emailVerified: true,
      providerName: 'google' as const,
    };

    describe('sign-in', () => {
      test('account_inactive when the linked user is disabled', async () => {
        mockUsersFindOne.mockResolvedValueOnce({
          _id: new ObjectId(),
          status: 'disabled',
        } as never);
        const response = mobileRes();

        await moduleExports.handleOAuthUserAuthentication(
          req,
          response,
          providerUser,
          mobileOutcome
        );

        expect(reportedErrorCode(response)).toBe('account_inactive');
      });

      test('account_inactive when auto-linking to a disabled user', async () => {
        mockUsersFindOne.mockResolvedValueOnce(null as never).mockResolvedValueOnce({
          _id: new ObjectId(),
          status: 'disabled',
          emails: [{ address: 'user@example.com', verified: true }],
        } as never);
        mockGetAuthConfig.mockReturnValue({ ...authConfig, oauthAccountLinking: 'auto' });
        const response = mobileRes();

        await moduleExports.handleOAuthUserAuthentication(
          req,
          response,
          providerUser,
          mobileOutcome
        );

        expect(reportedErrorCode(response)).toBe('account_inactive');
      });

      test('email_exists when the email belongs to another account (manual linking)', async () => {
        mockUsersFindOne.mockResolvedValueOnce(null as never).mockResolvedValueOnce({
          _id: new ObjectId(),
          status: 'active',
        } as never);
        const response = mobileRes();

        await moduleExports.handleOAuthUserAuthentication(
          req,
          response,
          providerUser,
          mobileOutcome
        );

        expect(reportedErrorCode(response)).toBe('email_exists');
      });

      test('email_exists when auto-linking finds the local email unverified', async () => {
        mockUsersFindOne.mockResolvedValueOnce(null as never).mockResolvedValueOnce({
          _id: new ObjectId(),
          status: 'active',
          emails: [{ address: 'user@example.com', verified: false }],
        } as never);
        mockGetAuthConfig.mockReturnValue({ ...authConfig, oauthAccountLinking: 'auto' });
        const response = mobileRes();

        await moduleExports.handleOAuthUserAuthentication(
          req,
          response,
          providerUser,
          mobileOutcome
        );

        expect(reportedErrorCode(response)).toBe('email_exists');
      });

      // A mobile callback writes nothing, so it checks the link it would make
      // before handing it to redemption.
      test('email_exists when the provider is linked to a different account', async () => {
        mockUsersFindOne.mockResolvedValueOnce(null as never).mockResolvedValueOnce({
          _id: new ObjectId(),
          status: 'active',
          emails: [{ address: 'user@example.com', verified: true }],
          authMethods: { google: { id: 'another-google-id' } },
        } as never);
        mockGetAuthConfig.mockReturnValue({ ...authConfig, oauthAccountLinking: 'auto' });
        const response = mobileRes();

        await moduleExports.handleOAuthUserAuthentication(
          req,
          response,
          providerUser,
          mobileOutcome
        );

        expect(reportedErrorCode(response)).toBe('email_exists');
      });

      test('email_required when the provider returns no email', async () => {
        mockUsersFindOne.mockResolvedValueOnce(null as never);
        const response = mobileRes();

        await moduleExports.handleOAuthUserAuthentication(
          req,
          response,
          { ...providerUser, email: '' as never },
          mobileOutcome
        );

        expect(reportedErrorCode(response)).toBe('email_required');
      });
    });

    describe('linking', () => {
      const linkOutcome = { platform: 'mobile' as const, redirectUri: 'myapp://auth' };

      beforeEach(() => {
        mockGetAuthConfig.mockReturnValue({
          ...authConfig,
          onAfterOAuthLink: vi.fn(),
          onOAuthLinkError: vi.fn(),
        });
      });

      const signedIn = () => {
        const userId = new ObjectId();
        mockGetCallContext.mockResolvedValue({
          session: { authToken: 'token', userId },
          connectionInfo: { ip: '1.1.1.1' },
        } as never);
        return userId;
      };

      test('not_signed_in without a signed-in user', async () => {
        mockGetCallContext.mockResolvedValue({
          session: { authToken: 'token', userId: null },
          connectionInfo: { ip: '1.1.1.1' },
        } as never);
        const response = mobileRes();

        await moduleExports.handleOAuthProviderLink(
          req,
          response,
          providerUser,
          undefined,
          linkOutcome
        );

        expect(reportedErrorCode(response)).toBe('not_signed_in');
      });

      test('invalid_state when the linking state holds a malformed user id', async () => {
        const response = mobileRes();

        await moduleExports.handleOAuthProviderLink(
          req,
          response,
          providerUser,
          'not-an-object-id',
          linkOutcome
        );

        expect(reportedErrorCode(response)).toBe('invalid_state');
      });

      test('account_inactive when the user is disabled', async () => {
        const userId = signedIn();
        mockUsersUpdateOne.mockResolvedValueOnce({ matchedCount: 0 } as never);
        mockUsersFindOne.mockResolvedValueOnce({ _id: userId, status: 'disabled' } as never);
        const response = mobileRes();

        await moduleExports.handleOAuthProviderLink(
          req,
          response,
          providerUser,
          undefined,
          linkOutcome
        );

        expect(reportedErrorCode(response)).toBe('account_inactive');
      });

      test('link_failed when a different provider account is already linked', async () => {
        const userId = signedIn();
        mockUsersUpdateOne.mockResolvedValueOnce({ matchedCount: 0 } as never);
        mockUsersFindOne.mockResolvedValueOnce({
          _id: userId,
          status: 'active',
          authMethods: { google: { id: 'different-google-id' } },
        } as never);
        const response = mobileRes();

        await moduleExports.handleOAuthProviderLink(
          req,
          response,
          providerUser,
          undefined,
          linkOutcome
        );

        expect(reportedErrorCode(response)).toBe('link_failed');
      });

      test('link_failed when the linking state is unexpected', async () => {
        const userId = signedIn();
        mockUsersUpdateOne.mockResolvedValueOnce({ matchedCount: 0 } as never);
        mockUsersFindOne.mockResolvedValueOnce({
          _id: userId,
          status: 'active',
          authMethods: { google: {} },
        } as never);
        const response = mobileRes();

        await moduleExports.handleOAuthProviderLink(
          req,
          response,
          providerUser,
          undefined,
          linkOutcome
        );

        expect(reportedErrorCode(response)).toBe('link_failed');
      });

      test('link_failed when the provider account belongs to another user', async () => {
        signedIn();
        mockUsersUpdateOne.mockRejectedValueOnce(
          new MongoServerError({ message: 'E11000 duplicate key error', code: 11000 }) as never
        );
        const response = mobileRes();

        await moduleExports.handleOAuthProviderLink(
          req,
          response,
          providerUser,
          undefined,
          linkOutcome
        );

        expect(reportedErrorCode(response)).toBe('link_failed');
      });
    });
  });

  describe('sendOAuthError', () => {
    test('returns JSON error when no errorComponent is configured', () => {
      mockGetAuthConfig.mockReturnValue({});

      moduleExports.sendOAuthError(res, 400, 'Something went wrong');

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error: 'Something went wrong' });
    });

    test('returns HTML when errorComponent is configured', () => {
      const mockErrorComponent = vi.fn().mockReturnValue('<html><body>Error</body></html>');
      mockGetAuthConfig.mockReturnValue({ errorComponent: mockErrorComponent });
      (res.send as ReturnType<typeof vi.fn>).mockClear();

      moduleExports.sendOAuthError(res, 500, 'Auth failed');

      expect(mockErrorComponent).toHaveBeenCalledWith({ error: 'Auth failed', statusCode: 500 });
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.send).toHaveBeenCalledWith('<html><body>Error</body></html>');
      expect(res.json).not.toHaveBeenCalled();
    });

    test('falls back to JSON when errorComponent returns falsy', () => {
      const mockErrorComponent = vi.fn().mockReturnValue(null);
      mockGetAuthConfig.mockReturnValue({ errorComponent: mockErrorComponent });

      moduleExports.sendOAuthError(res, 403, 'Forbidden');

      expect(mockErrorComponent).toHaveBeenCalledWith({ error: 'Forbidden', statusCode: 403 });
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ error: 'Forbidden' });
    });
    test('falls back to JSON when errorComponent throws', () => {
      const mockErrorComponent = vi.fn().mockImplementation(() => {
        throw new Error('render failed');
      });

      mockGetAuthConfig.mockReturnValue({ errorComponent: mockErrorComponent });

      moduleExports.sendOAuthError(res, 500, 'Server error');

      expect(mockErrorComponent).toHaveBeenCalledWith({
        error: 'Server error',
        statusCode: 500,
      });

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ error: 'Server error' });
      // Printed once, for the Logs page.
      expect(mockLogError).toHaveBeenCalledWith('Unhandled error in authConfig.errorComponent:', {
        error: expect.objectContaining({ message: 'render failed' }),
      });
      expect(mockCaptureError).not.toHaveBeenCalled();
    });

    describe('oauthErrorRedirectUrl', () => {
      beforeEach(() => {
        mockGetConfig.mockImplementation((key: string) =>
          key === '_system.site.url' ? 'https://app.example.com' : undefined
        );
      });

      const redirectRes = () =>
        ({
          set: vi.fn(),
          status: vi.fn().mockReturnThis(),
          redirect: vi.fn(),
          json: vi.fn(),
          send: vi.fn(),
        }) as unknown as Response;

      test('redirects to the configured URL with error and errorCode', () => {
        const webRes = redirectRes();
        mockGetAuthConfig.mockReturnValue({ oauthErrorRedirectUrl: '/login' });

        moduleExports.sendOAuthError(
          webRes,
          400,
          'Auth failed',
          { platform: 'web' },
          'email_exists'
        );

        expect(webRes.redirect).toHaveBeenCalledWith(
          'https://app.example.com/login?error=Auth+failed&errorCode=email_exists'
        );
        expect(webRes.status).not.toHaveBeenCalled();
        expect(webRes.json).not.toHaveBeenCalled();
        expect(webRes.send).not.toHaveBeenCalled();
      });

      test('defaults errorCode to oauth_failed', () => {
        const webRes = redirectRes();
        mockGetAuthConfig.mockReturnValue({ oauthErrorRedirectUrl: '/login' });

        moduleExports.sendOAuthError(webRes, 500, 'Auth failed');

        expect(webRes.redirect).toHaveBeenCalledWith(
          'https://app.example.com/login?error=Auth+failed&errorCode=oauth_failed'
        );
      });

      test('keeps the message out of the Referer header', () => {
        const webRes = redirectRes();
        mockGetAuthConfig.mockReturnValue({ oauthErrorRedirectUrl: '/login' });

        moduleExports.sendOAuthError(webRes, 400, 'Auth failed');

        expect(webRes.set).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
      });

      test('takes precedence over errorComponent', () => {
        const webRes = redirectRes();
        const mockErrorComponent = vi.fn().mockReturnValue('<html></html>');
        mockGetAuthConfig.mockReturnValue({
          oauthErrorRedirectUrl: '/login',
          errorComponent: mockErrorComponent,
        });

        moduleExports.sendOAuthError(webRes, 400, 'Auth failed');

        expect(webRes.redirect).toHaveBeenCalled();
        expect(mockErrorComponent).not.toHaveBeenCalled();
        expect(webRes.send).not.toHaveBeenCalled();
      });

      test('falls back to the local site URL when _system.site.url is unset', () => {
        const webRes = redirectRes();
        mockGetConfig.mockReturnValue(undefined);
        mockGetAuthConfig.mockReturnValue({ oauthErrorRedirectUrl: '/login' });

        moduleExports.sendOAuthError(webRes, 400, 'Auth failed');

        expect(webRes.redirect).toHaveBeenCalledWith(
          'http://localhost:3000/login?error=Auth+failed&errorCode=oauth_failed'
        );
      });

      test('falls back to JSON when the redirect cannot be built', () => {
        const webRes = redirectRes();
        // No usable base, so a relative target has nothing to resolve against.
        mockGetConfig.mockReturnValue(undefined);
        vi.spyOn(localConfig, 'getLocalSiteUrl').mockReturnValue('');
        mockGetAuthConfig.mockReturnValue({ oauthErrorRedirectUrl: '/login' });

        moduleExports.sendOAuthError(webRes, 400, 'Auth failed');

        expect(webRes.redirect).not.toHaveBeenCalled();
        expect(webRes.status).toHaveBeenCalledWith(400);
        expect(webRes.json).toHaveBeenCalledWith({ error: 'Auth failed' });
        expect(mockLogError).toHaveBeenCalledWith(
          '[modelence] Could not build the OAuth error redirect',
          expect.objectContaining({
            oauthErrorRedirectUrl: '/login',
            siteUrl: '',
            error: expect.any(Error),
          })
        );
        expect(mockCaptureError).not.toHaveBeenCalled();

        // clearAllMocks leaves a spy's implementation in place, so this one
        // would otherwise blank the site URL for every later test.
        vi.restoreAllMocks();
      });

      test('does not apply to initiation-time errors, which stay JSON', () => {
        const apiRes = redirectRes();
        mockGetAuthConfig.mockReturnValue({ oauthErrorRedirectUrl: '/login' });

        moduleExports.sendOAuthError(
          apiRes,
          400,
          'A redirectUri is required for mobile authentication.',
          { platform: 'api' },
          'invalid_redirect'
        );

        expect(apiRes.redirect).not.toHaveBeenCalled();
        expect(apiRes.status).toHaveBeenCalledWith(400);
        expect(apiRes.json).toHaveBeenCalledWith({
          error: 'A redirectUri is required for mobile authentication.',
        });
      });

      test('does not apply to mobile flows, which use the deep link', () => {
        const mobileRes = redirectRes();
        mockGetAuthConfig.mockReturnValue({ oauthErrorRedirectUrl: '/login' });

        moduleExports.sendOAuthError(
          mobileRes,
          400,
          'Auth failed',
          { platform: 'mobile', redirectUri: 'myapp://auth' },
          'invalid_state'
        );

        expect(mobileRes.redirect).toHaveBeenCalledTimes(1);
        const target = (mobileRes.redirect as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
        expect(target.startsWith('myapp://auth')).toBe(true);
      });
    });
  });
});
