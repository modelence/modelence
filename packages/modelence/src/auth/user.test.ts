import { beforeEach, describe, expect, test, vi } from 'vitest';
import { MongoServerError } from 'mongodb';

const mockRandomBytes = vi.fn();
const mockInsertOne = vi.fn();
const mockDbDisposableEmailDomains = { name: 'disposable' };
const mockEmailVerificationTokensCollection = { name: 'verification' };
const mockResetPasswordTokensCollection = { name: 'reset' };
const mockMagicLinkTokensCollection = { name: 'magicLink' };

const mockUpdateDisposableEmailListCron = vi.fn();
const mockHandleLoginWithPassword = vi.fn();
const mockHandleLogout = vi.fn();
const mockHandleSignupWithPassword = vi.fn();
const mockHandleVerifyEmail = vi.fn();
const mockHandleVerifyEmailMutation = vi.fn();
const mockHandleResendEmailVerification = vi.fn();
const mockHandleSendResetPasswordToken = vi.fn();
const mockHandleResetPassword = vi.fn();
const mockHandleResetPasswordLanding = vi.fn();
const mockHandleSendMagicLink = vi.fn();
const mockHandleLoginWithMagicLink = vi.fn();
const mockHandleLoginWithOneTimeCode = vi.fn();
const mockHandleLoginWithOAuth = vi.fn();
const mockHandleMagicLinkLanding = vi.fn();
const mockGetOwnProfile = vi.fn();
const mockHandleUpdateProfile = vi.fn();

const moduleCtorMock = vi.fn();

vi.doMock('crypto', () => ({
  randomBytes: mockRandomBytes,
}));

vi.doMock('./db', () => ({
  usersCollection: {
    insertOne: mockInsertOne,
  },
  dbDisposableEmailDomains: mockDbDisposableEmailDomains,
  emailVerificationTokensCollection: mockEmailVerificationTokensCollection,
  resetPasswordTokensCollection: mockResetPasswordTokensCollection,
  magicLinkTokensCollection: mockMagicLinkTokensCollection,
}));

vi.doMock('./disposableEmails', () => ({
  updateDisposableEmailListCron: mockUpdateDisposableEmailListCron,
}));

vi.doMock('./login', () => ({
  handleLoginWithPassword: mockHandleLoginWithPassword,
  handleLogout: mockHandleLogout,
}));

vi.doMock('./profile', () => ({
  getOwnProfile: mockGetOwnProfile,
  handleUpdateProfile: mockHandleUpdateProfile,
}));

vi.doMock('./signup', () => ({
  handleSignupWithPassword: mockHandleSignupWithPassword,
}));

vi.doMock('./verification', () => ({
  handleVerifyEmail: mockHandleVerifyEmail,
  handleVerifyEmailMutation: mockHandleVerifyEmailMutation,
  handleResendEmailVerification: mockHandleResendEmailVerification,
}));

vi.doMock('./resetPassword', () => ({
  handleSendResetPasswordToken: mockHandleSendResetPasswordToken,
  handleResetPassword: mockHandleResetPassword,
  handleResetPasswordLanding: mockHandleResetPasswordLanding,
}));

vi.doMock('./magicLink', () => ({
  handleSendMagicLink: mockHandleSendMagicLink,
  handleLoginWithMagicLink: mockHandleLoginWithMagicLink,
  handleLoginWithOneTimeCode: mockHandleLoginWithOneTimeCode,
  handleMagicLinkLanding: mockHandleMagicLinkLanding,
}));

vi.doMock('./loginWithOAuth', () => ({
  handleLoginWithOAuth: mockHandleLoginWithOAuth,
}));

const mockTime = {
  seconds: vi.fn((value: number) => value * 1000),
  minutes: vi.fn((value: number) => value * 60 * 1000),
  hours: vi.fn((value: number) => value * 60 * 60 * 1000),
  days: vi.fn((value: number) => value * 24 * 60 * 60 * 1000),
};

vi.doMock('../time', () => ({
  time: mockTime,
}));

class ModuleMock {
  name: string;
  config: unknown;
  constructor(name: string, config: unknown) {
    moduleCtorMock(name, config);
    this.name = name;
    this.config = config;
  }
}

vi.doMock('../app/module', () => ({
  Module: ModuleMock,
}));

const { createGuestUser, buildAuthRateLimits, default: userModule } = await import('./user');

describe('auth/user', () => {
  beforeEach(() => {
    mockRandomBytes.mockReset();
    mockInsertOne.mockReset();
  });

  test('createGuestUser inserts guest account and returns id', async () => {
    mockRandomBytes.mockReturnValue({
      toString: () => 'abc+/XYZ==',
    });
    const insertedId = 'guest-id';
    mockInsertOne.mockResolvedValue({ insertedId } as never);

    const result = await createGuestUser();

    expect(mockRandomBytes).toHaveBeenCalledWith(9);
    expect(mockInsertOne).toHaveBeenCalledWith({
      handle: 'guest_abcabXYZ==',
      status: 'active',
      createdAt: expect.any(Date),
      authMethods: {},
    });
    expect(result).toBe(insertedId);
  });

  test('createGuestUser retries when handle collides and succeeds on next attempt', async () => {
    let callCount = 0;
    mockRandomBytes.mockImplementation(() => {
      callCount++;
      return { toString: () => (callCount === 1 ? 'collide123' : 'success123') };
    });

    const duplicateError = new MongoServerError({ message: 'duplicate key error' });
    duplicateError.code = 11000;

    const insertedId = 'guest-id-after-retry';
    mockInsertOne
      .mockRejectedValueOnce(duplicateError)
      .mockResolvedValueOnce({ insertedId } as never);

    const result = await createGuestUser();

    expect(mockInsertOne).toHaveBeenCalledTimes(2);
    expect(mockInsertOne).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ handle: 'guest_collide123' })
    );
    expect(mockInsertOne).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ handle: 'guest_success123' })
    );
    expect(result).toBe(insertedId);
  });

  test('createGuestUser throws when max collision retry attempts are exhausted', async () => {
    mockRandomBytes.mockReturnValue({
      toString: () => 'duplicate99',
    });

    const duplicateError = new MongoServerError({ message: 'duplicate key error' });
    duplicateError.code = 11000;

    mockInsertOne.mockRejectedValue(duplicateError);

    await expect(createGuestUser()).rejects.toThrow(
      'Could not generate unique guest handle after exhausting all attempts.'
    );
    expect(mockInsertOne).toHaveBeenCalledTimes(5);
  });

  test('createGuestUser rethrows non-collision errors without retrying', async () => {
    mockRandomBytes.mockReturnValue({
      toString: () => 'guest123',
    });
    mockInsertOne.mockRejectedValueOnce(new Error('database connection lost'));

    await expect(createGuestUser()).rejects.toThrow('database connection lost');
    expect(mockInsertOne).toHaveBeenCalledTimes(1);
  });

  test('module registers stores, handlers, and rate limits', () => {
    expect(userModule).toBeInstanceOf(ModuleMock);

    expect(moduleCtorMock).toHaveBeenCalledWith(
      '_system.user',
      expect.objectContaining({
        stores: expect.arrayContaining([
          expect.objectContaining({ insertOne: mockInsertOne }),
          mockDbDisposableEmailDomains,
          mockEmailVerificationTokensCollection,
          mockResetPasswordTokensCollection,
          mockMagicLinkTokensCollection,
        ]),
        queries: {
          getOwnProfile: mockGetOwnProfile,
        },
        mutations: expect.objectContaining({
          signupWithPassword: mockHandleSignupWithPassword,
          loginWithPassword: mockHandleLoginWithPassword,
          logout: mockHandleLogout,
          verifyEmail: mockHandleVerifyEmailMutation,
          resendEmailVerification: mockHandleResendEmailVerification,
          sendResetPasswordToken: mockHandleSendResetPasswordToken,
          resetPassword: mockHandleResetPassword,
          sendMagicLink: mockHandleSendMagicLink,
          loginWithMagicLink: mockHandleLoginWithMagicLink,
          loginWithOneTimeCode: mockHandleLoginWithOneTimeCode,
          updateProfile: mockHandleUpdateProfile,
        }),
        cronJobs: {
          updateDisposableEmailList: mockUpdateDisposableEmailListCron,
        },
        rateLimits: expect.arrayContaining([
          expect.objectContaining({ bucket: 'signup', limit: 20 }),
          expect.objectContaining({ bucket: 'signupAttempt', limit: 50 }),
          expect.objectContaining({ bucket: 'signin', limit: 50 }),
          expect.objectContaining({ bucket: 'verification', limit: 1 }),
          expect.objectContaining({ bucket: 'passwordReset', limit: 10 }),
          expect.objectContaining({ bucket: 'magicLink', limit: 10 }),
        ]),
        routes: [
          {
            path: '/api/_internal/auth/verify-email',
            handlers: {
              get: mockHandleVerifyEmail,
            },
          },
          {
            path: '/api/_internal/auth/reset-password',
            handlers: {
              get: mockHandleResetPasswordLanding,
            },
          },
          {
            path: '/api/_internal/auth/magic-link',
            handlers: {
              get: mockHandleMagicLinkLanding,
            },
          },
        ],
      })
    );
  });

  describe('buildAuthRateLimits', () => {
    beforeEach(() => {
      mockTime.seconds.mockClear();
      mockTime.minutes.mockClear();
      mockTime.hours.mockClear();
      mockTime.days.mockClear();
    });

    test('returns default limits when called with no config', () => {
      const rules = buildAuthRateLimits();

      const signup15m = rules.find((r) => r.bucket === 'signup' && r.window === 15 * 60 * 1000);
      const signupDay = rules.find(
        (r) => r.bucket === 'signup' && r.window === 24 * 60 * 60 * 1000
      );
      expect(signup15m?.limit).toBe(20);
      expect(signupDay?.limit).toBe(200);

      const attempt15m = rules.find(
        (r) => r.bucket === 'signupAttempt' && r.window === 15 * 60 * 1000
      );
      const attemptDay = rules.find(
        (r) => r.bucket === 'signupAttempt' && r.window === 24 * 60 * 60 * 1000
      );
      expect(attempt15m?.limit).toBe(50);
      expect(attemptDay?.limit).toBe(500);

      expect(mockTime.seconds).toHaveBeenCalledWith(60);
      expect(mockTime.minutes).toHaveBeenCalledWith(15);
      expect(mockTime.hours).toHaveBeenCalledWith(1);
      expect(mockTime.days).toHaveBeenCalledWith(1);
    });

    test('covers all auth buckets', () => {
      const rules = buildAuthRateLimits();

      const buckets = new Set(rules.map((r) => r.bucket));
      expect(buckets).toEqual(
        new Set([
          'signup',
          'signupAttempt',
          'signin',
          'verification',
          'verifyEmail',
          'passwordReset',
          'magicLink',
          'oneTimeCode',
          'oauthExchange',
          'updateProfile',
          'sessionInit',
        ])
      );
    });

    test('limits failed sign-in attempts per email by default', () => {
      const rules = buildAuthRateLimits();

      const signinEmailRules = rules.filter((r) => r.bucket === 'signin' && r.type === 'email');
      expect(signinEmailRules).toEqual([
        { bucket: 'signin', type: 'email', window: 15 * 60 * 1000, limit: 10 },
      ]);
    });

    test('allows the per-email sign-in limit to be overridden', () => {
      const rules = buildAuthRateLimits({
        signin: [{ type: 'email', window: 15 * 60 * 1000, limit: 3 }],
      });

      const signinEmailRules = rules.filter((r) => r.bucket === 'signin' && r.type === 'email');
      expect(signinEmailRules).toEqual([
        { bucket: 'signin', type: 'email', window: 15 * 60 * 1000, limit: 3 },
      ]);
    });

    test('allows adding a daily per-email sign-in rule', () => {
      const rules = buildAuthRateLimits({
        signin: [{ type: 'email', window: 24 * 60 * 60 * 1000, limit: 50 }],
      });

      const signinEmailRules = rules.filter((r) => r.bucket === 'signin' && r.type === 'email');
      expect(signinEmailRules).toEqual([
        { bucket: 'signin', type: 'email', window: 15 * 60 * 1000, limit: 10 },
        { bucket: 'signin', type: 'email', window: 24 * 60 * 60 * 1000, limit: 50 },
      ]);
    });

    test('limits verification resends per IP and per email by default', () => {
      const rules = buildAuthRateLimits();

      const verificationRules = rules.filter((r) => r.bucket === 'verification');
      expect(verificationRules).toEqual([
        { bucket: 'verification', type: 'ip', window: 15 * 60 * 1000, limit: 10 },
        { bucket: 'verification', type: 'ip', window: 24 * 60 * 60 * 1000, limit: 100 },
        { bucket: 'verification', type: 'email', window: 60 * 1000, limit: 1 },
        { bucket: 'verification', type: 'email', window: 24 * 60 * 60 * 1000, limit: 10 },
      ]);
    });

    test('allows the per-email verification limits to be overridden', () => {
      const rules = buildAuthRateLimits({
        verification: [{ type: 'email', window: 60 * 1000, limit: 3 }],
      });

      const email60s = rules.find(
        (r) => r.bucket === 'verification' && r.type === 'email' && r.window === 60 * 1000
      );
      const emailDay = rules.find(
        (r) => r.bucket === 'verification' && r.type === 'email' && r.window === 24 * 60 * 60 * 1000
      );
      expect(email60s?.limit).toBe(3);
      expect(emailDay?.limit).toBe(10);
    });

    test('allows the per-IP verification limits to be overridden', () => {
      const rules = buildAuthRateLimits({
        verification: [{ type: 'ip', window: 15 * 60 * 1000, limit: 3 }],
      });

      const ip15m = rules.find(
        (r) => r.bucket === 'verification' && r.type === 'ip' && r.window === 15 * 60 * 1000
      );
      const ipDay = rules.find(
        (r) => r.bucket === 'verification' && r.type === 'ip' && r.window === 24 * 60 * 60 * 1000
      );
      expect(ip15m?.limit).toBe(3);
      expect(ipDay?.limit).toBe(100);
    });

    test('limits email verification token redemptions per IP by default', () => {
      const rules = buildAuthRateLimits();

      const verifyEmailRules = rules.filter((r) => r.bucket === 'verifyEmail');
      expect(verifyEmailRules).toEqual([
        { bucket: 'verifyEmail', type: 'ip', window: 15 * 60 * 1000, limit: 60 },
        { bucket: 'verifyEmail', type: 'ip', window: 24 * 60 * 60 * 1000, limit: 600 },
      ]);
    });

    test('allows the per-IP verifyEmail limits to be overridden', () => {
      const rules = buildAuthRateLimits({
        verifyEmail: [{ type: 'ip', window: 15 * 60 * 1000, limit: 5 }],
      });

      const ip15m = rules.find(
        (r) => r.bucket === 'verifyEmail' && r.type === 'ip' && r.window === 15 * 60 * 1000
      );
      const ipDay = rules.find(
        (r) => r.bucket === 'verifyEmail' && r.type === 'ip' && r.window === 24 * 60 * 60 * 1000
      );
      expect(ip15m?.limit).toBe(5);
      expect(ipDay?.limit).toBe(600);
    });

    test('allows profile update limits to be overridden', () => {
      const rules = buildAuthRateLimits({
        updateProfile: [{ type: 'user', window: 15 * 60 * 1000, limit: 10 }],
      });

      const profileRules = rules.filter((rule) => rule.bucket === 'updateProfile');
      expect(profileRules).toEqual([
        { bucket: 'updateProfile', type: 'user', window: 15 * 60 * 1000, limit: 10 },
        { bucket: 'updateProfile', type: 'user', window: 24 * 60 * 60 * 1000, limit: 200 },
      ]);
    });

    test('limits anonymous session initialization per IP by default', () => {
      const rules = buildAuthRateLimits();

      const sessionRules = rules.filter((rule) => rule.bucket === 'sessionInit');
      expect(sessionRules).toEqual([
        { bucket: 'sessionInit', type: 'ip', window: 15 * 60 * 1000, limit: 100 },
        { bucket: 'sessionInit', type: 'ip', window: 24 * 60 * 60 * 1000, limit: 1000 },
      ]);
    });

    test('allows session initialization limits to be overridden', () => {
      const rules = buildAuthRateLimits({
        sessionInit: [{ type: 'ip', window: 15 * 60 * 1000, limit: 50 }],
      });

      const sessionRules = rules.filter((rule) => rule.bucket === 'sessionInit');
      expect(sessionRules).toEqual([
        { bucket: 'sessionInit', type: 'ip', window: 15 * 60 * 1000, limit: 50 },
        { bucket: 'sessionInit', type: 'ip', window: 24 * 60 * 60 * 1000, limit: 1000 },
      ]);
    });

    test('array override merges into defaults by (bucket, type, window)', () => {
      const rules = buildAuthRateLimits({
        signup: [
          { type: 'ip', window: 15 * 60 * 1000, limit: 10 },
          { type: 'ip', window: 24 * 60 * 60 * 1000, limit: 30 },
        ],
      });

      const signupRules = rules.filter((r) => r.bucket === 'signup');
      expect(signupRules).toEqual([
        { bucket: 'signup', type: 'ip', window: 15 * 60 * 1000, limit: 10 },
        { bucket: 'signup', type: 'ip', window: 24 * 60 * 60 * 1000, limit: 30 },
      ]);
    });

    test('array override of a single window preserves the other defaults', () => {
      const rules = buildAuthRateLimits({
        signup: [{ type: 'ip', window: 15 * 60 * 1000, limit: 5 }],
      });

      const signupRules = rules.filter((r) => r.bucket === 'signup');
      expect(signupRules).toHaveLength(2);
      const signup15m = signupRules.find((r) => r.window === 15 * 60 * 1000);
      const signupDay = signupRules.find((r) => r.window === 24 * 60 * 60 * 1000);
      expect(signup15m?.limit).toBe(5);
      expect(signupDay?.limit).toBe(200);
    });

    test('array override can add new windows alongside the defaults', () => {
      const rules = buildAuthRateLimits({
        signup: [
          { type: 'ip', window: 60 * 1000, limit: 2 },
          { type: 'ip', window: 60 * 60 * 1000, limit: 20 },
        ],
      });

      const signupRules = rules.filter((r) => r.bucket === 'signup');
      // 2 defaults + 2 additions = 4
      expect(signupRules).toHaveLength(4);
      const windows = signupRules.map((r) => r.window).sort((a, b) => a - b);
      expect(windows).toEqual([60 * 1000, 15 * 60 * 1000, 60 * 60 * 1000, 24 * 60 * 60 * 1000]);
    });

    test('empty array override leaves the bucket defaults intact', () => {
      const rules = buildAuthRateLimits({ signup: [] });
      const signupRules = rules.filter((r) => r.bucket === 'signup');
      expect(signupRules).toHaveLength(2);
    });

    test('array override on one bucket leaves other buckets at defaults', () => {
      const rules = buildAuthRateLimits({
        signup: [{ type: 'ip', window: 15 * 60 * 1000, limit: 7 }],
      });

      const signinRules = rules.filter((r) => r.bucket === 'signin');
      expect(signinRules).toHaveLength(3);
      const signin15m = signinRules.find((r) => r.type === 'ip' && r.window === 15 * 60 * 1000);
      expect(signin15m?.limit).toBe(50);
    });

    test('overrides applied across multiple buckets', () => {
      const rules = buildAuthRateLimits({
        signup: [{ type: 'ip', window: 24 * 60 * 60 * 1000, limit: 10 }],
        signin: [
          { type: 'ip', window: 15 * 60 * 1000, limit: 5 },
          { type: 'ip', window: 24 * 60 * 60 * 1000, limit: 20 },
        ],
        passwordReset: [
          { type: 'email', window: 60 * 60 * 1000, limit: 2 },
          { type: 'email', window: 24 * 60 * 60 * 1000, limit: 3 },
        ],
      });

      const signupDay = rules.find(
        (r) => r.bucket === 'signup' && r.window === 24 * 60 * 60 * 1000
      );
      expect(signupDay?.limit).toBe(10);

      const signin15m = rules.find(
        (r) => r.bucket === 'signin' && r.type === 'ip' && r.window === 15 * 60 * 1000
      );
      const signinDay = rules.find(
        (r) => r.bucket === 'signin' && r.type === 'ip' && r.window === 24 * 60 * 60 * 1000
      );
      expect(signin15m?.limit).toBe(5);
      expect(signinDay?.limit).toBe(20);

      const pwResetEmailHour = rules.find(
        (r) => r.bucket === 'passwordReset' && r.type === 'email' && r.window === 60 * 60 * 1000
      );
      const pwResetEmailDay = rules.find(
        (r) =>
          r.bucket === 'passwordReset' && r.type === 'email' && r.window === 24 * 60 * 60 * 1000
      );
      expect(pwResetEmailHour?.limit).toBe(2);
      expect(pwResetEmailDay?.limit).toBe(3);
    });
  });
});
