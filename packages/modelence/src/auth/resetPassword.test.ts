import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { MockedFunction } from 'vitest';
import { ObjectId } from 'mongodb';
import { createHash as actualCreateHash } from 'crypto';
import type { Context } from '@/methods/types';
import type { usersCollection, resetPasswordTokensCollection } from './db';

const sha256 = (value: string) => actualCreateHash('sha256').update(value).digest('hex');

type UsersCollection = typeof usersCollection;
type ResetPasswordTokensCollection = typeof resetPasswordTokensCollection;

const mockUsersFindOne: MockedFunction<UsersCollection['findOne']> = vi.fn();
const mockUsersUpdateOne: MockedFunction<UsersCollection['updateOne']> = vi.fn();
const mockResetTokensInsertOne: MockedFunction<ResetPasswordTokensCollection['insertOne']> =
  vi.fn();
const mockResetTokensFindOne: MockedFunction<ResetPasswordTokensCollection['findOne']> = vi.fn();
const mockResetTokensDeleteOne: MockedFunction<ResetPasswordTokensCollection['deleteOne']> =
  vi.fn();
const mockResetTokensFindOneAndDelete: MockedFunction<
  ResetPasswordTokensCollection['findOneAndDelete']
> = vi.fn();
const mockGetEmailConfig = vi.fn();
const mockGetAuthConfig = vi.fn();
const mockHtmlToText: MockedFunction<(html: string) => string> = vi.fn();
const mockValidateEmail: MockedFunction<(email: string) => string> = vi.fn();
const mockValidatePassword: MockedFunction<(password: string) => string> = vi.fn();
const mockRandomBytes = vi.fn();
const mockBcryptHash: MockedFunction<(password: string, rounds: number) => Promise<string>> =
  vi.fn();
const mockTime = { hours: vi.fn() };
const mockConsumeRateLimit = vi.fn();
const mockGetConfig = vi.fn();
const mockInvalidateAllUserSessions = vi.fn();
const mockMagicLinkTokensDeleteMany = vi.fn();
const mockResetTokensDeleteMany = vi.fn();
const mockClaimUnverifiedEmail = vi.fn(async (_userId: unknown, _email: string) => null);

const mockLogError = vi.fn();
const mockCaptureError = vi.fn();
vi.doMock('@/telemetry', async () => ({
  ...(await vi.importActual<typeof import('@/telemetry')>('@/telemetry')),
  logError: mockLogError,
  captureError: mockCaptureError,
}));

vi.doMock('./session', () => ({
  invalidateAllUserSessions: mockInvalidateAllUserSessions,
}));

vi.doMock('./claimEmail', () => ({
  claimUnverifiedEmail: mockClaimUnverifiedEmail,
}));

vi.doMock('@/server', () => ({
  consumeRateLimit: mockConsumeRateLimit,
}));

vi.doMock('@/config/server', () => ({
  getConfig: mockGetConfig,
  getPublicConfigs: vi.fn().mockReturnValue({}),
}));

vi.doMock('./db', () => ({
  usersCollection: {
    findOne: mockUsersFindOne,
    updateOne: mockUsersUpdateOne,
  },
  resetPasswordTokensCollection: {
    insertOne: mockResetTokensInsertOne,
    findOne: mockResetTokensFindOne,
    deleteOne: mockResetTokensDeleteOne,
    findOneAndDelete: mockResetTokensFindOneAndDelete,
    deleteMany: mockResetTokensDeleteMany,
  },
  magicLinkTokensCollection: {
    deleteMany: mockMagicLinkTokensDeleteMany,
  },
}));

vi.doMock('@/app/emailConfig', () => ({
  getEmailConfig: mockGetEmailConfig,
}));

vi.doMock('@/app/authConfig', () => ({
  getAuthConfig: mockGetAuthConfig,
}));

vi.doMock('@/utils', () => ({
  htmlToText: mockHtmlToText,
}));

vi.doMock('./validators', () => ({
  validateEmail: mockValidateEmail,
  validatePassword: mockValidatePassword,
}));

vi.doMock('crypto', () => ({
  randomBytes: mockRandomBytes,
  // tokenHash.ts (imported transitively) needs the real createHash.
  createHash: actualCreateHash,
}));

vi.doMock('bcrypt', () => ({
  default: {
    hash: mockBcryptHash,
  },
}));

vi.doMock('@/time', () => ({
  time: mockTime,
}));

const resetPasswordModule = await import('./resetPassword');
const { handleSendResetPasswordToken, handleResetPassword, handleResetPasswordLanding } =
  resetPasswordModule;

const createContext = (overrides: Partial<Context> = {}): Context => ({
  session: overrides.session ?? null,
  user: overrides.user ?? null,
  roles: overrides.roles ?? [],
  clientInfo: {
    screenWidth: 0,
    screenHeight: 0,
    windowWidth: 0,
    windowHeight: 0,
    pixelRatio: 1,
    orientation: null,
    ...(overrides.clientInfo ?? {}),
  },
  connectionInfo: {
    ...(overrides.connectionInfo ?? {}),
  },
  req: overrides.req ?? null,
  res: overrides.res ?? null,
});

const createMockUser = (
  overrides: Partial<{
    _id: ObjectId;
    handle: string;
    emails: { address: string; verified: boolean }[];
    status: 'active' | 'disabled' | 'deleted';
    createdAt: Date;
    authMethods: {
      password?: { hash: string };
      google?: { id: string };
      github?: { id: string };
    };
  }> = {}
) =>
  ({
    _id: overrides._id ?? new ObjectId(),
    handle: overrides.handle ?? 'testuser',
    emails: overrides.emails ?? [{ address: 'test@example.com', verified: true }],
    status: overrides.status ?? 'active',
    createdAt: overrides.createdAt ?? new Date(),
    authMethods: overrides.authMethods ?? { password: { hash: 'hashedpassword' } },
  }) as Awaited<ReturnType<UsersCollection['findOne']>>;

const createMockResetToken = (
  overrides: Partial<{
    _id: ObjectId;
    userId: ObjectId;
    email: string;
    token: string;
    expiresAt: Date;
    createdAt: Date;
  }> = {}
) =>
  ({
    _id: overrides._id ?? new ObjectId(),
    userId: overrides.userId ?? new ObjectId(),
    email: overrides.email ?? 'user@example.com',
    token: overrides.token ?? 'token123',
    expiresAt: overrides.expiresAt ?? new Date(Date.now() + 1000000),
    createdAt: overrides.createdAt ?? new Date(),
  }) as Awaited<ReturnType<ResetPasswordTokensCollection['findOne']>>;

describe('auth/resetPassword', () => {
  const mockEmailProvider = {
    sendEmail: vi.fn(async (_message: unknown) => {}),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetEmailConfig.mockReturnValue({
      provider: mockEmailProvider,
      from: 'test@example.com',
      passwordReset: {
        subject: 'Reset your password',
        redirectUrl: '/reset-password',
      },
    });
    mockGetAuthConfig.mockReturnValue({});
    mockConsumeRateLimit.mockResolvedValue(undefined as never);
    mockHtmlToText.mockImplementation((html: string) => html.replace(/<[^>]*>/g, ''));
    mockTime.hours.mockReturnValue(3600000); // 1 hour in ms
    mockGetConfig.mockReturnValue('https://example.com');
    mockUsersUpdateOne.mockResolvedValue({ matchedCount: 1 } as never);
  });

  describe('handleSendResetPasswordToken', () => {
    test('checks rate limit before sending email', async () => {
      const email = 'user@example.com';
      const ip = '127.0.0.1';

      mockValidateEmail.mockReturnValue(email);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          emails: [{ address: email, verified: true }],
          authMethods: { password: { hash: 'hash' } },
        })
      );
      mockRandomBytes.mockReturnValue({
        toString: () => 'token',
      });

      await handleSendResetPasswordToken(
        { email },
        createContext({ connectionInfo: { baseUrl: 'https://example.com', ip } })
      );

      expect(mockConsumeRateLimit).toHaveBeenCalledWith({
        bucket: 'passwordReset',
        type: 'ip',
        value: ip,
      });
      expect(mockConsumeRateLimit).toHaveBeenCalledWith({
        bucket: 'passwordReset',
        type: 'email',
        value: email,
      });
    });
    test('sends reset email for valid user with password auth', async () => {
      const email = 'user@example.com';
      const userId = new ObjectId();
      const resetToken = 'abc123token';

      mockValidateEmail.mockReturnValue(email);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          _id: userId,
          emails: [{ address: email, verified: true }],
          authMethods: { password: { hash: 'hashedpassword' } },
          status: 'active',
        })
      );
      mockRandomBytes.mockReturnValue({
        toString: () => resetToken,
      });

      const result = await handleSendResetPasswordToken(
        { email },
        createContext({ connectionInfo: { baseUrl: 'https://example.com' } })
      );

      expect(mockValidateEmail).toHaveBeenCalledWith(email);
      expect(mockUsersFindOne).toHaveBeenCalledWith(
        { 'emails.address': email, status: { $nin: ['deleted', 'disabled'] } },
        { collation: { locale: 'en', strength: 2 } }
      );
      // Token is stored hashed at rest, never as the raw value.
      expect(mockResetTokensInsertOne).toHaveBeenCalledWith({
        userId,
        email,
        token: sha256(resetToken),
        createdAt: expect.any(Date),
        expiresAt: expect.any(Date),
      });
      // Email links to the server landing route carrying the raw token, not the SPA page.
      expect(mockEmailProvider.sendEmail).toHaveBeenCalledWith({
        to: email,
        from: 'test@example.com',
        subject: 'Reset your password',
        text: expect.any(String),
        html: expect.stringContaining(
          `https://example.com/api/_internal/auth/reset-password?token=${resetToken}`
        ),
      });
      expect(result).toEqual({
        success: true,
        message: 'If an account with that email exists, a password reset link has been sent',
      });
    });

    test('returns success message even if user does not exist', async () => {
      const email = 'nonexistent@example.com';

      mockValidateEmail.mockReturnValue(email);
      mockUsersFindOne.mockResolvedValue(null);

      const result = await handleSendResetPasswordToken(
        { email },
        createContext({ connectionInfo: { baseUrl: 'https://example.com' } })
      );

      expect(mockResetTokensInsertOne).not.toHaveBeenCalled();
      expect(mockEmailProvider.sendEmail).not.toHaveBeenCalled();
      expect(result).toEqual({
        success: true,
        message: 'If an account with that email exists, a password reset link has been sent',
      });
    });

    test('sends a reset email to a passwordless account (set-password flow)', async () => {
      // Magic-link / OAuth-only accounts have no `authMethods.password`. Reset
      // is the documented way to ADD a password, so a real email must be sent —
      // not silently dead-ended.
      const email = 'magiclink@example.com';
      const resetToken = 'passwordless-token';

      mockValidateEmail.mockReturnValue(email);
      mockRandomBytes.mockReturnValue({ toString: () => resetToken });
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          emails: [{ address: email, verified: true }],
          authMethods: {}, // No password (nor any) auth method
          status: 'active',
        })
      );

      const result = await handleSendResetPasswordToken(
        { email },
        createContext({ connectionInfo: { baseUrl: 'https://example.com' } })
      );

      expect(mockResetTokensInsertOne).toHaveBeenCalledWith(
        expect.objectContaining({ email, token: sha256(resetToken) })
      );
      expect(mockEmailProvider.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: email,
          html: expect.stringContaining(
            `https://example.com/api/_internal/auth/reset-password?token=${resetToken}`
          ),
        })
      );
      expect(result).toEqual({
        success: true,
        message: 'If an account with that email exists, a password reset link has been sent',
      });
    });

    test('sends a reset email to an OAuth-only account (add-password flow)', async () => {
      // Same set-password path for OAuth-only accounts: dropping the
      // password-required guard lets these users add a local password too.
      const email = 'oauth@example.com';
      const resetToken = 'oauth-token';

      mockValidateEmail.mockReturnValue(email);
      mockRandomBytes.mockReturnValue({ toString: () => resetToken });
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          emails: [{ address: email, verified: true }],
          authMethods: { google: { id: '12345' } }, // No password method
          status: 'active',
        })
      );

      const result = await handleSendResetPasswordToken(
        { email },
        createContext({ connectionInfo: { baseUrl: 'https://example.com' } })
      );

      expect(mockResetTokensInsertOne).toHaveBeenCalledWith(
        expect.objectContaining({ email, token: sha256(resetToken) })
      );
      expect(mockEmailProvider.sendEmail).toHaveBeenCalled();
      expect(result).toEqual({
        success: true,
        message: 'If an account with that email exists, a password reset link has been sent',
      });
    });

    test('throws error if email provider is not configured', async () => {
      const email = 'user@example.com';

      mockValidateEmail.mockReturnValue(email);
      mockGetEmailConfig.mockReturnValue({ provider: null });
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          emails: [{ address: email, verified: true }],
          authMethods: { password: { hash: 'hash' } },
          status: 'active',
        })
      );

      await expect(
        handleSendResetPasswordToken(
          { email },
          createContext({ connectionInfo: { baseUrl: 'https://example.com' } })
        )
      ).rejects.toThrow('Email provider is not configured');
    });

    test('fails the same way for unknown emails when the provider is not configured', async () => {
      mockValidateEmail.mockReturnValue('nobody@example.com');
      mockGetEmailConfig.mockReturnValue({ provider: null });
      mockUsersFindOne.mockResolvedValue(null);

      await expect(
        handleSendResetPasswordToken(
          { email: 'nobody@example.com' },
          createContext({ connectionInfo: { baseUrl: 'https://example.com' } })
        )
      ).rejects.toThrow('Email provider is not configured');

      expect(mockUsersFindOne).not.toHaveBeenCalled();
    });

    test('uses default email template if custom template not provided', async () => {
      const email = 'user@example.com';
      const resetToken = 'token123';

      mockValidateEmail.mockReturnValue(email);
      mockGetEmailConfig.mockReturnValue({
        provider: mockEmailProvider,
        from: 'test@example.com',
        passwordReset: {
          subject: 'Reset your password',
          template: undefined,
          redirectUrl: '/reset',
        },
      });
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          emails: [{ address: email, verified: true }],
          authMethods: { password: { hash: 'hash' } },
          status: 'active',
        })
      );
      mockRandomBytes.mockReturnValue({
        toString: () => resetToken,
      });

      await handleSendResetPasswordToken(
        { email },
        createContext({ connectionInfo: { baseUrl: 'https://example.com' } })
      );

      expect(mockEmailProvider.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          html: expect.stringContaining(email),
        })
      );
    });

    test('uses custom email template if provided', async () => {
      const email = 'user@example.com';
      const resetToken = 'customtoken';
      type TemplateProps = { email: string; resetUrl: string; name: string };
      const customTemplate = ({ email: templateEmail, resetUrl }: TemplateProps) =>
        `<p>Custom: ${templateEmail} - ${resetUrl}</p>`;

      mockValidateEmail.mockReturnValue(email);
      mockGetEmailConfig.mockReturnValue({
        provider: mockEmailProvider,
        from: 'test@example.com',
        passwordReset: {
          subject: 'Reset your password',
          template: customTemplate,
          redirectUrl: '/reset',
        },
      });
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          emails: [{ address: email, verified: true }],
          authMethods: { password: { hash: 'hash' } },
          status: 'active',
        })
      );
      mockRandomBytes.mockReturnValue({
        toString: () => resetToken,
      });

      await handleSendResetPasswordToken(
        { email },
        createContext({ connectionInfo: { baseUrl: 'https://example.com' } })
      );

      expect(mockEmailProvider.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          html: `<p>Custom: ${email} - https://example.com/api/_internal/auth/reset-password?token=${resetToken}</p>`,
        })
      );
    });

    test('uses MODELENCE_SITE_URL when provided', async () => {
      const email = 'user@example.com';
      const resetToken = 'token456';

      mockGetConfig.mockReturnValue('https://custom.com');

      mockValidateEmail.mockReturnValue(email);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          emails: [{ address: email, verified: true }],
          authMethods: { password: { hash: 'hash' } },
          status: 'active',
        })
      );
      mockRandomBytes.mockReturnValue({
        toString: () => resetToken,
      });

      await handleSendResetPasswordToken(
        { email },
        createContext({ connectionInfo: { baseUrl: 'https://fallback.com' } })
      );

      expect(mockEmailProvider.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          html: expect.stringContaining(
            'https://custom.com/api/_internal/auth/reset-password?token='
          ),
        })
      );
    });

    test('never builds the link from the request host when _system.site.url is unset', async () => {
      // The request-derived base URL comes from Host / X-Forwarded-Host, which
      // an anonymous caller controls. Using it would email a genuine reset token
      // inside a link to the caller's host (password reset poisoning).
      const email = 'user@example.com';

      mockGetConfig.mockReturnValue(undefined); // no _system.site.url
      mockValidateEmail.mockReturnValue(email);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          emails: [{ address: email, verified: true }],
          authMethods: { password: { hash: 'hash' } },
          status: 'active',
        })
      );
      mockRandomBytes.mockReturnValue({ toString: () => 'tok' });

      await expect(
        handleSendResetPasswordToken(
          { email },
          createContext({ connectionInfo: { baseUrl: 'http://attacker.example' } })
        )
      ).rejects.toThrow(/site\.url|MODELENCE_SITE_URL/);

      expect(mockResetTokensInsertOne).not.toHaveBeenCalled();
      expect(mockEmailProvider.sendEmail).not.toHaveBeenCalled();
    });

    test('fails the same way for unknown emails when _system.site.url is unset', async () => {
      // The config check runs before the user lookup, so the error never
      // depends on whether the address is registered.
      mockGetConfig.mockReturnValue(undefined);
      mockValidateEmail.mockReturnValue('nobody@example.com');
      mockUsersFindOne.mockResolvedValue(null);

      await expect(
        handleSendResetPasswordToken(
          { email: 'nobody@example.com' },
          createContext({ connectionInfo: { baseUrl: 'https://example.com' } })
        )
      ).rejects.toThrow(/site\.url|MODELENCE_SITE_URL/);

      expect(mockUsersFindOne).not.toHaveBeenCalled();
    });

    test('throws (no email sent) when no base URL can be resolved', async () => {
      const email = 'user@example.com';

      mockGetConfig.mockReturnValue(undefined); // no _system.site.url
      mockValidateEmail.mockReturnValue(email);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          emails: [{ address: email, verified: true }],
          authMethods: { password: { hash: 'hash' } },
          status: 'active',
        })
      );
      mockRandomBytes.mockReturnValue({ toString: () => 'tok' });

      await expect(
        handleSendResetPasswordToken({ email }, createContext({ connectionInfo: {} }))
      ).rejects.toThrow(/site\.url|MODELENCE_SITE_URL/);

      // Neither an orphaned token nor a broken link.
      expect(mockResetTokensInsertOne).not.toHaveBeenCalled();
      expect(mockEmailProvider.sendEmail).not.toHaveBeenCalled();
    });

    test('email always links to the server landing route regardless of redirectUrl', async () => {
      // redirectUrl now configures only the SPA page the landing route redirects
      // to after stashing the token; the email itself always targets the server
      // landing route so the raw token never reaches a client-rendered URL.
      const email = 'user@example.com';
      const resetToken = 'token000';

      mockValidateEmail.mockReturnValue(email);
      mockGetEmailConfig.mockReturnValue({
        provider: mockEmailProvider,
        from: 'test@example.com',
        passwordReset: {
          subject: 'Reset your password',
          redirectUrl: 'https://external.com/custom-reset',
        },
      });
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          emails: [{ address: email, verified: true }],
          authMethods: { password: { hash: 'hash' } },
          status: 'active',
        })
      );
      mockRandomBytes.mockReturnValue({
        toString: () => resetToken,
      });

      await handleSendResetPasswordToken(
        { email },
        createContext({ connectionInfo: { baseUrl: 'https://example.com' } })
      );

      expect(mockEmailProvider.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          html: expect.stringContaining(
            `https://example.com/api/_internal/auth/reset-password?token=${resetToken}`
          ),
        })
      );
      // The raw external SPA URL must not appear with the token.
      expect(mockEmailProvider.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          html: expect.not.stringContaining('https://external.com/custom-reset?token='),
        })
      );
    });

    test('sets token expiry to 1 hour from now', async () => {
      const email = 'user@example.com';
      const oneHourMs = 3600000;

      mockValidateEmail.mockReturnValue(email);
      mockTime.hours.mockReturnValue(oneHourMs);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          emails: [{ address: email, verified: true }],
          authMethods: { password: { hash: 'hash' } },
          status: 'active',
        })
      );
      mockRandomBytes.mockReturnValue({
        toString: () => 'token',
      });

      await handleSendResetPasswordToken(
        { email },
        createContext({ connectionInfo: { baseUrl: 'https://example.com' } })
      );

      expect(mockResetTokensInsertOne).toHaveBeenCalledWith(
        expect.objectContaining({
          expiresAt: expect.any(Date),
        })
      );

      const call = mockResetTokensInsertOne.mock.calls[0]?.[0] as {
        expiresAt: Date;
        createdAt: Date;
      };
      const expiresAt = call.expiresAt.getTime();
      const createdAt = call.createdAt.getTime();
      const diff = expiresAt - createdAt;

      expect(diff).toBe(oneHourMs);
    });
  });

  describe('handleResetPassword', () => {
    test('successfully resets password with valid token', async () => {
      const token = 'validtoken123';
      const password = 'NewP@ssw0rd!';
      const hashedPassword = 'hashedNewPassword';
      const userId = new ObjectId();
      const email = 'user@example.com';

      mockValidatePassword.mockReturnValue(password);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          _id: userId,
          emails: [{ address: email, verified: false }],
          authMethods: { password: { hash: 'oldHash' } },
        })
      );
      mockBcryptHash.mockResolvedValue(hashedPassword);

      // Token is found read-only, then claimed atomically by _id at the commit point.
      const tokenDoc = createMockResetToken({
        userId,
        email,
        token,
        expiresAt: new Date(Date.now() + 1000000),
        createdAt: new Date(),
      });
      mockResetTokensFindOne.mockResolvedValue(tokenDoc);
      mockResetTokensFindOneAndDelete.mockResolvedValue(tokenDoc);

      const result = await handleResetPassword({ token, password }, createContext());

      expect(mockValidatePassword).toHaveBeenCalledWith(password);
      // Lookup is keyed by the hashed token; the claim is keyed by _id.
      expect(mockResetTokensFindOne).toHaveBeenCalledWith({ token: sha256(token) });
      expect(mockResetTokensFindOneAndDelete).toHaveBeenCalledWith({ _id: tokenDoc!._id });
      expect(mockUsersFindOne).toHaveBeenCalledWith({ _id: userId });
      expect(mockBcryptHash).toHaveBeenCalledWith(password, 10);
      expect(mockClaimUnverifiedEmail).toHaveBeenCalledWith(userId, email);
      expect(mockUsersUpdateOne).toHaveBeenCalledTimes(1);
      expect(mockUsersUpdateOne).toHaveBeenCalledWith(
        { _id: userId, status: { $nin: ['deleted', 'disabled'] } },
        { $set: { 'authMethods.password.hash': hashedPassword } }
      );
      expect(mockInvalidateAllUserSessions).toHaveBeenCalledWith(userId);
      expect(mockResetTokensDeleteOne).not.toHaveBeenCalled();
      expect(result).toEqual({
        success: true,
        message: 'Password has been reset successfully',
      });
    });

    test('runs the validatePassword hook with the reset context', async () => {
      const token = 'validtoken123';
      const password = 'NewP@ssw0rd!';
      const userId = new ObjectId();
      const email = 'user@example.com';
      const validatePasswordHook = vi.fn();

      mockGetAuthConfig.mockReturnValue({ validatePassword: validatePasswordHook });
      mockValidatePassword.mockReturnValue(password);
      mockUsersFindOne.mockResolvedValue(createMockUser({ _id: userId }));
      mockBcryptHash.mockResolvedValue('hashedNewPassword');

      const tokenDoc = createMockResetToken({ userId, email, token });
      mockResetTokensFindOne.mockResolvedValue(tokenDoc);
      mockResetTokensFindOneAndDelete.mockResolvedValue(tokenDoc);

      await handleResetPassword({ token, password }, createContext());

      expect(validatePasswordHook).toHaveBeenCalledWith({
        password,
        email,
        context: 'reset',
      });
    });

    test('still runs validatePassword for legacy tokens without an email field', async () => {
      const token = 'validtoken123';
      const password = 'NewP@ssw0rd!';
      const userId = new ObjectId();
      const validatePasswordHook = vi.fn();

      mockGetAuthConfig.mockReturnValue({ validatePassword: validatePasswordHook });
      mockValidatePassword.mockReturnValue(password);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({ _id: userId, emails: [{ address: 'User@Example.com', verified: true }] })
      );
      mockBcryptHash.mockResolvedValue('hashedNewPassword');

      // Legacy token: no `email` field.
      const tokenDoc = createMockResetToken({ userId, token });
      delete (tokenDoc as unknown as { email?: string }).email;
      mockResetTokensFindOne.mockResolvedValue(tokenDoc);
      mockResetTokensFindOneAndDelete.mockResolvedValue(tokenDoc);

      await handleResetPassword({ token, password }, createContext());

      // Falls back to the user's stored address, lowercased — the policy must
      // not be skipped just because the token predates the email field.
      expect(validatePasswordHook).toHaveBeenCalledWith({
        password,
        email: 'user@example.com',
        context: 'reset',
      });
    });

    test('rejects a password the validatePassword hook throws on, without writing a hash', async () => {
      const token = 'validtoken123';
      // Clears the framework floor of 8 but violates an app policy of 12.
      const password = 'shortpass9';
      const userId = new ObjectId();

      mockGetAuthConfig.mockReturnValue({
        validatePassword: () => {
          throw new Error('Password must be at least 12 characters');
        },
      });
      mockValidatePassword.mockReturnValue(password);
      mockUsersFindOne.mockResolvedValue(createMockUser({ _id: userId }));

      const tokenDoc = createMockResetToken({ userId, token });
      mockResetTokensFindOne.mockResolvedValue(tokenDoc);
      mockResetTokensFindOneAndDelete.mockResolvedValue(tokenDoc);

      await expect(handleResetPassword({ token, password }, createContext())).rejects.toThrow(
        'Password must be at least 12 characters'
      );

      // The policy runs before the commit point, so nothing was written...
      expect(mockBcryptHash).not.toHaveBeenCalled();
      expect(mockUsersUpdateOne).not.toHaveBeenCalled();
      expect(mockInvalidateAllUserSessions).not.toHaveBeenCalled();
      // ...and the token stays unclaimed so the same link can be retried with a
      // compliant password, along with the user's other reset links.
      expect(mockResetTokensFindOneAndDelete).not.toHaveBeenCalled();
      expect(mockResetTokensDeleteMany).not.toHaveBeenCalled();
    });

    test('awaits an async validatePassword hook before setting the password', async () => {
      const token = 'validtoken123';
      const password = 'NewP@ssw0rd!';
      const userId = new ObjectId();

      mockGetAuthConfig.mockReturnValue({
        validatePassword: async () => {
          await Promise.resolve();
          throw new Error('Password was found in a breach database');
        },
      });
      mockValidatePassword.mockReturnValue(password);
      mockUsersFindOne.mockResolvedValue(createMockUser({ _id: userId }));

      const tokenDoc = createMockResetToken({ userId, token });
      mockResetTokensFindOne.mockResolvedValue(tokenDoc);
      mockResetTokensFindOneAndDelete.mockResolvedValue(tokenDoc);

      await expect(handleResetPassword({ token, password }, createContext())).rejects.toThrow(
        'Password was found in a breach database'
      );

      expect(mockBcryptHash).not.toHaveBeenCalled();
      expect(mockUsersUpdateOne).not.toHaveBeenCalled();
    });

    test('claims the address before setting the new password, so the claim cannot wipe it', async () => {
      // A reset can be the first proof that someone owns the address. The claim
      // then drops the password and OAuth providers whoever pre-registered it
      // attached; run after the password write, it would drop the new one too.
      const token = 'validtoken123';
      const password = 'NewP@ssw0rd!';
      const userId = new ObjectId();
      const email = 'user@example.com';

      mockValidatePassword.mockReturnValue(password);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          _id: userId,
          emails: [{ address: email, verified: false }],
          authMethods: {
            password: { hash: 'attacker-hash' },
            google: { id: 'attacker-google-id' },
          },
        })
      );
      mockBcryptHash.mockResolvedValue('hashedNewPassword');

      const tokenDoc = createMockResetToken({ userId, email, token });
      mockResetTokensFindOne.mockResolvedValue(tokenDoc);
      mockResetTokensFindOneAndDelete.mockResolvedValue(tokenDoc);

      await handleResetPassword({ token, password }, createContext());

      expect(mockClaimUnverifiedEmail).toHaveBeenCalledWith(userId, email);
      expect(mockClaimUnverifiedEmail.mock.invocationCallOrder[0]).toBeLessThan(
        mockUsersUpdateOne.mock.invocationCallOrder[0]
      );
      // Sessions are signed out whether or not the claim ran.
      expect(mockInvalidateAllUserSessions).toHaveBeenCalledWith(userId);
    });

    test('revokes outstanding magic link tokens for all of the user emails, lowercased', async () => {
      const token = 'validtoken123';
      const password = 'NewP@ssw0rd!';
      const userId = new ObjectId();

      mockValidatePassword.mockReturnValue(password);
      // Stored addresses keep their original casing (e.g. OAuth-created accounts),
      // but magic link tokens are stored under the lowercased email — the revoke
      // must line up with the stored keys, and cover every address on the user.
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          _id: userId,
          emails: [
            { address: 'User@Example.com', verified: true },
            { address: 'ALT@Example.com', verified: true },
          ],
          authMethods: { password: { hash: 'oldHash' } },
        })
      );
      mockBcryptHash.mockResolvedValue('hashedNewPassword');

      const tokenDoc = createMockResetToken({ userId, email: 'user@example.com', token });
      mockResetTokensFindOne.mockResolvedValue(tokenDoc);
      mockResetTokensFindOneAndDelete.mockResolvedValue(tokenDoc);

      await handleResetPassword({ token, password }, createContext());

      // Sessions are invalidated AND every outstanding magic link/code is deleted,
      // so a link issued before the reset can't log an attacker back in.
      expect(mockInvalidateAllUserSessions).toHaveBeenCalledWith(userId);
      expect(mockMagicLinkTokensDeleteMany).toHaveBeenCalledWith({
        email: { $in: ['user@example.com', 'alt@example.com'] },
      });
    });

    test("revokes the user's other outstanding reset tokens", async () => {
      const token = 'validtoken123';
      const password = 'NewP@ssw0rd!';
      const userId = new ObjectId();

      mockValidatePassword.mockReturnValue(password);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          _id: userId,
          authMethods: { password: { hash: 'oldHash' } },
        })
      );
      mockBcryptHash.mockResolvedValue('hashedNewPassword');

      const tokenDoc = createMockResetToken({ userId, email: 'user@example.com', token });
      mockResetTokensFindOne.mockResolvedValue(tokenDoc);
      mockResetTokensFindOneAndDelete.mockResolvedValue(tokenDoc);

      await handleResetPassword({ token, password }, createContext());

      // A link requested before this reset must not be able to set the password again.
      expect(mockResetTokensDeleteMany).toHaveBeenCalledWith({ userId });
    });

    test('revokes the other reset tokens even if a later step fails', async () => {
      const token = 'validtoken123';
      const password = 'NewP@ssw0rd!';
      const userId = new ObjectId();

      mockValidatePassword.mockReturnValue(password);
      mockUsersFindOne.mockResolvedValue(createMockUser({ _id: userId }));
      mockBcryptHash.mockResolvedValue('hashedNewPassword');
      mockInvalidateAllUserSessions.mockRejectedValueOnce(new Error('database unavailable'));

      const tokenDoc = createMockResetToken({ userId, email: 'user@example.com', token });
      mockResetTokensFindOne.mockResolvedValue(tokenDoc);
      mockResetTokensFindOneAndDelete.mockResolvedValue(tokenDoc);

      await expect(handleResetPassword({ token, password }, createContext())).rejects.toThrow(
        'database unavailable'
      );

      // The password has already changed, so the other links must already be gone.
      expect(mockUsersUpdateOne).toHaveBeenCalled();
      expect(mockResetTokensDeleteMany).toHaveBeenCalledWith({ userId });
    });

    test('does not revoke reset tokens when the token was already claimed', async () => {
      const token = 'validtoken123';
      const password = 'NewP@ssw0rd!';
      const userId = new ObjectId();

      mockValidatePassword.mockReturnValue(password);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          _id: userId,
          authMethods: { password: { hash: 'oldHash' } },
        })
      );
      mockBcryptHash.mockResolvedValue('hashedNewPassword');

      const tokenDoc = createMockResetToken({ userId, email: 'user@example.com', token });
      mockResetTokensFindOne.mockResolvedValue(tokenDoc);
      // A concurrent request consumed the token first.
      mockResetTokensFindOneAndDelete.mockResolvedValue(null);

      await expect(handleResetPassword({ token, password }, createContext())).rejects.toThrow(
        'Invalid or expired reset token'
      );
      expect(mockResetTokensDeleteMany).not.toHaveBeenCalled();
    });

    test('does not attempt to revoke magic link tokens when the user has no emails', async () => {
      const token = 'validtoken123';
      const password = 'NewP@ssw0rd!';
      const userId = new ObjectId();

      mockValidatePassword.mockReturnValue(password);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          _id: userId,
          emails: [],
          authMethods: { password: { hash: 'oldHash' } },
        })
      );
      mockBcryptHash.mockResolvedValue('hashedNewPassword');

      const tokenDoc = createMockResetToken({ userId, token });
      mockResetTokensFindOne.mockResolvedValue(tokenDoc);
      mockResetTokensFindOneAndDelete.mockResolvedValue(tokenDoc);

      await handleResetPassword({ token, password }, createContext());

      expect(mockMagicLinkTokensDeleteMany).not.toHaveBeenCalled();
    });

    test('skips email verification for legacy tokens without email field', async () => {
      const token = 'legacytoken';
      const password = 'NewP@ssw0rd!';
      const userId = new ObjectId();

      mockValidatePassword.mockReturnValue(password);
      const legacyDoc = {
        _id: new ObjectId(),
        userId,
        token,
        expiresAt: new Date(Date.now() + 1000000),
        createdAt: new Date(),
        // no email field — simulates a legacy token
      };
      mockResetTokensFindOne.mockResolvedValue(legacyDoc as never);
      mockResetTokensFindOneAndDelete.mockResolvedValue(legacyDoc as never);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({ _id: userId, authMethods: { password: { hash: 'oldHash' } } })
      );
      mockBcryptHash.mockResolvedValue('hashedPassword');

      await handleResetPassword({ token, password }, createContext());

      expect(mockClaimUnverifiedEmail).not.toHaveBeenCalled();
      expect(mockUsersUpdateOne).toHaveBeenCalledTimes(1);
      expect(mockUsersUpdateOne).toHaveBeenCalledWith(
        { _id: userId, status: { $nin: ['deleted', 'disabled'] } },
        { $set: { 'authMethods.password.hash': 'hashedPassword' } }
      );
      expect(mockInvalidateAllUserSessions).toHaveBeenCalledWith(userId);
    });

    test('throws error if reset token not found', async () => {
      const token = 'invalidtoken';
      const password = 'NewP@ssw0rd!';

      mockValidatePassword.mockReturnValue(password);
      mockResetTokensFindOne.mockResolvedValue(null);

      await expect(handleResetPassword({ token, password }, createContext())).rejects.toThrow(
        'Invalid or expired reset token'
      );

      // Nothing was consumed and the password was never touched.
      expect(mockResetTokensFindOneAndDelete).not.toHaveBeenCalled();
      expect(mockBcryptHash).not.toHaveBeenCalled();
      expect(mockUsersUpdateOne).not.toHaveBeenCalled();
    });

    test('throws error and deletes token if token is expired', async () => {
      const token = 'expiredtoken';
      const password = 'NewP@ssw0rd!';
      const userId = new ObjectId();

      mockValidatePassword.mockReturnValue(password);
      const expiredDoc = createMockResetToken({
        userId,
        token,
        expiresAt: new Date(Date.now() - 1000), // Expired 1 second ago
        createdAt: new Date(Date.now() - 4000000),
      });
      mockResetTokensFindOne.mockResolvedValue(expiredDoc);
      mockResetTokensFindOneAndDelete.mockResolvedValue(expiredDoc);

      await expect(handleResetPassword({ token, password }, createContext())).rejects.toThrow(
        'Reset token has expired'
      );

      // Expired token is removed (claimed by _id) and the password never touched.
      expect(mockResetTokensFindOneAndDelete).toHaveBeenCalledWith({ _id: expiredDoc!._id });
      expect(mockBcryptHash).not.toHaveBeenCalled();
      expect(mockUsersUpdateOne).not.toHaveBeenCalled();
    });

    test('throws error if user not found and does NOT consume the token', async () => {
      const token = 'validtoken';
      const password = 'NewP@ssw0rd!';
      const userId = new ObjectId();

      mockValidatePassword.mockReturnValue(password);
      mockResetTokensFindOne.mockResolvedValue(
        createMockResetToken({
          userId,
          token,
          expiresAt: new Date(Date.now() + 1000000),
          createdAt: new Date(),
        })
      );
      mockUsersFindOne.mockResolvedValue(null);

      await expect(handleResetPassword({ token, password }, createContext())).rejects.toThrow(
        'User not found'
      );

      expect(mockBcryptHash).not.toHaveBeenCalled();
      expect(mockUsersUpdateOne).not.toHaveBeenCalled();
      // The link stays valid so the user can retry — token must NOT be consumed.
      expect(mockResetTokensFindOneAndDelete).not.toHaveBeenCalled();
    });

    test.each(['disabled', 'deleted'] as const)(
      'rejects password reset for %s user, burns token, and clears cookie without mutating account',
      async (status) => {
        const token = 'validtoken';
        const password = 'NewP@ssw0rd!';
        const userId = new ObjectId();

        mockValidatePassword.mockReturnValue(password);
        const tokenDoc = createMockResetToken({
          userId,
          email: 'user@example.com',
          token,
          expiresAt: new Date(Date.now() + 1000000),
          createdAt: new Date(),
        });
        mockResetTokensFindOne.mockResolvedValue(tokenDoc);
        mockResetTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        mockUsersFindOne.mockResolvedValue(createMockUser({ _id: userId, status }));

        const clearCookie = vi.fn();
        const httpContext = {
          ...createContext(),
          res: { clearCookie },
        };

        await expect(
          handleResetPassword({ token, password }, httpContext as never)
        ).rejects.toThrow('User account is not active');

        expect(mockResetTokensFindOneAndDelete).toHaveBeenCalledWith({ _id: tokenDoc!._id });
        expect(clearCookie).toHaveBeenCalledWith('resetPasswordToken', {
          httpOnly: true,
          secure: false,
          sameSite: 'lax',
          path: '/api/_internal/',
        });
        expect(mockClaimUnverifiedEmail).not.toHaveBeenCalled();
        expect(mockUsersUpdateOne).not.toHaveBeenCalled();
      }
    );

    test('aborts cleanly if user is disabled or deleted concurrently before updateOne', async () => {
      const token = 'validtoken';
      const password = 'NewP@ssw0rd!';
      const userId = new ObjectId();

      mockValidatePassword.mockReturnValue(password);
      const tokenDoc = createMockResetToken({
        userId,
        email: 'user@example.com',
        token,
        expiresAt: new Date(Date.now() + 1000000),
        createdAt: new Date(),
      });
      mockResetTokensFindOne.mockResolvedValue(tokenDoc);
      mockResetTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
      mockUsersFindOne.mockResolvedValue(createMockUser({ _id: userId, status: 'active' }));
      mockBcryptHash.mockResolvedValue('hashedPassword');
      mockUsersUpdateOne.mockResolvedValueOnce({ matchedCount: 0 } as never);

      const clearCookie = vi.fn();
      const httpContext = {
        ...createContext(),
        res: { clearCookie },
      };

      await expect(handleResetPassword({ token, password }, httpContext as never)).rejects.toThrow(
        'User not found'
      );

      expect(mockUsersUpdateOne).toHaveBeenCalledWith(
        { _id: userId, status: { $nin: ['deleted', 'disabled'] } },
        { $set: { 'authMethods.password.hash': 'hashedPassword' } }
      );
      expect(mockInvalidateAllUserSessions).not.toHaveBeenCalled();
      expect(mockMagicLinkTokensDeleteMany).not.toHaveBeenCalled();
      expect(clearCookie).toHaveBeenCalled();
    });

    test('validates password before resetting', async () => {
      const token = 'validtoken';
      const weakPassword = '123';
      const userId = new ObjectId();

      mockValidatePassword.mockImplementation(() => {
        throw new Error('Password must be at least 8 characters');
      });
      mockResetTokensFindOne.mockResolvedValue(
        createMockResetToken({
          userId,
          token,
          expiresAt: new Date(Date.now() + 1000000),
          createdAt: new Date(),
        })
      );

      await expect(
        handleResetPassword({ token, password: weakPassword }, createContext())
      ).rejects.toThrow('Password must be at least 8 characters');

      expect(mockBcryptHash).not.toHaveBeenCalled();
      expect(mockUsersUpdateOne).not.toHaveBeenCalled();
      // Validation runs before the token is claimed, so the token is left intact.
      expect(mockResetTokensFindOneAndDelete).not.toHaveBeenCalled();
    });

    test('uses bcrypt with salt rounds 10', async () => {
      const token = 'validtoken';
      const password = 'SecureP@ssw0rd';
      const userId = new ObjectId();

      mockValidatePassword.mockReturnValue(password);
      const tokenDoc = createMockResetToken({
        userId,
        token,
        expiresAt: new Date(Date.now() + 1000000),
        createdAt: new Date(),
      });
      mockResetTokensFindOne.mockResolvedValue(tokenDoc);
      mockResetTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          _id: userId,
          emails: [{ address: 'user@example.com', verified: true }],
        })
      );
      mockBcryptHash.mockResolvedValue('hashResult');

      await handleResetPassword({ token, password }, createContext());

      expect(mockBcryptHash).toHaveBeenCalledWith(password, 10);
    });

    test('consumes the reset token atomically by _id (single-use) on success', async () => {
      const token = 'onetimetoken';
      const password = 'NewP@ssw0rd!';
      const userId = new ObjectId();

      mockValidatePassword.mockReturnValue(password);
      const tokenDoc = createMockResetToken({
        userId,
        token,
        expiresAt: new Date(Date.now() + 1000000),
        createdAt: new Date(),
      });
      mockResetTokensFindOne.mockResolvedValue(tokenDoc);
      mockResetTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({
          _id: userId,
          emails: [{ address: 'user@example.com', verified: true }],
        })
      );
      mockBcryptHash.mockResolvedValue('hashedPassword');

      await handleResetPassword({ token, password }, createContext());

      // Exactly one atomic claim by _id; no separate deleteOne.
      expect(mockResetTokensFindOneAndDelete).toHaveBeenCalledTimes(1);
      expect(mockResetTokensFindOneAndDelete).toHaveBeenCalledWith({ _id: tokenDoc!._id });
      expect(mockResetTokensDeleteOne).not.toHaveBeenCalled();
    });

    test('aborts without changing the password if the token was already claimed', async () => {
      // Simulates a concurrent request that consumed the token between the
      // read and the commit: findOne returns the doc, but the claim returns null.
      const token = 'racedtoken';
      const password = 'NewP@ssw0rd!';
      const userId = new ObjectId();

      mockValidatePassword.mockReturnValue(password);
      mockResetTokensFindOne.mockResolvedValue(
        createMockResetToken({ userId, token, expiresAt: new Date(Date.now() + 1e6) })
      );
      mockUsersFindOne.mockResolvedValue(createMockUser({ _id: userId }));
      mockBcryptHash.mockResolvedValue('hashedPassword');
      mockResetTokensFindOneAndDelete.mockResolvedValue(null); // lost the race

      await expect(handleResetPassword({ token, password }, createContext())).rejects.toThrow(
        'Invalid or expired reset token'
      );

      // Password must not be updated when the claim is lost.
      expect(mockUsersUpdateOne).not.toHaveBeenCalled();
      expect(mockInvalidateAllUserSessions).not.toHaveBeenCalled();
    });

    test('reads the token from the httpOnly cookie when present, ignoring args', async () => {
      const cookieToken = 'cookie-token';
      const password = 'NewP@ssw0rd!';
      const userId = new ObjectId();

      mockValidatePassword.mockReturnValue(password);
      const tokenDoc = createMockResetToken({
        userId,
        token: cookieToken,
        expiresAt: new Date(Date.now() + 1e6),
      });
      mockResetTokensFindOne.mockResolvedValue(tokenDoc);
      mockResetTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
      mockUsersFindOne.mockResolvedValue(createMockUser({ _id: userId }));
      mockBcryptHash.mockResolvedValue('hashedPassword');

      const clearCookie = vi.fn();
      const httpContext = {
        ...createContext(),
        req: { cookies: { resetPasswordToken: cookieToken } },
        res: { clearCookie },
      };

      // args.token is a decoy — the cookie value must win.
      await handleResetPassword({ token: 'decoy-arg-token', password }, httpContext as never);

      expect(mockResetTokensFindOne).toHaveBeenCalledWith({ token: sha256(cookieToken) });
      expect(mockResetTokensFindOne).not.toHaveBeenCalledWith({
        token: sha256('decoy-arg-token'),
      });
      // Cookie is cleared after a successful reset, with the same flags it was
      // set with so the browser actually removes the httpOnly cookie.
      expect(clearCookie).toHaveBeenCalledWith('resetPasswordToken', {
        httpOnly: true,
        secure: false,
        sameSite: 'lax',
        path: '/api/_internal/',
      });
    });

    test('looks up the token only by its hash (no plaintext fallback)', async () => {
      const token = 'a'.repeat(64);
      const password = 'NewP@ssw0rd!';
      const userId = new ObjectId();
      const tokenDoc = createMockResetToken({
        userId,
        token: sha256(token),
        expiresAt: new Date(Date.now() + 1e6),
      });

      mockValidatePassword.mockReturnValue(password);
      mockResetTokensFindOne.mockResolvedValue(tokenDoc);
      mockResetTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
      mockUsersFindOne.mockResolvedValue(createMockUser({ _id: userId }));
      mockBcryptHash.mockResolvedValue('hashedPassword');

      await handleResetPassword({ token, password }, createContext());

      // Exactly one lookup, by hash — never a plaintext match against the column.
      expect(mockResetTokensFindOne).toHaveBeenCalledTimes(1);
      expect(mockResetTokensFindOne).toHaveBeenCalledWith({ token: sha256(token) });
    });

    test('rejects a leaked stored hash replayed as the bearer token', async () => {
      // An attacker who leaks the DB knows the stored value (the SHA-256 digest).
      // Submitting that digest as the token must NOT match: the lookup hashes it
      // again, so it can never equal the stored hash. This is the regression the
      // removed plaintext fallback would have allowed.
      const rawToken = 'b'.repeat(64);
      const storedHash = sha256(rawToken);
      const password = 'NewP@ssw0rd!';

      mockValidatePassword.mockReturnValue(password);
      // The DB only contains the stored hash; no doc has token === sha256(storedHash).
      mockResetTokensFindOne.mockResolvedValue(null);

      await expect(
        handleResetPassword({ token: storedHash, password }, createContext())
      ).rejects.toThrow('Invalid or expired reset token');

      expect(mockResetTokensFindOne).toHaveBeenCalledWith({ token: sha256(storedHash) });
      expect(mockResetTokensFindOneAndDelete).not.toHaveBeenCalled();
    });
  });

  describe('handleResetPasswordLanding', () => {
    const makeParams = (token: string | undefined, cookie = vi.fn()) => ({
      query: token === undefined ? {} : { token },
      res: { cookie },
      req: { protocol: 'https', get: () => 'app.example.com' },
    });

    test('sets an httpOnly cookie and redirects to the tokenless SPA page when valid', async () => {
      mockGetConfig.mockReturnValue('https://example.com');
      mockGetEmailConfig.mockReturnValue({ passwordReset: { redirectUrl: '/new-password' } });
      const token = 'valid-landing-token';
      mockResetTokensFindOne.mockResolvedValue(
        createMockResetToken({ token, expiresAt: new Date(Date.now() + 1e6) })
      );

      const cookie = vi.fn();
      const result = await handleResetPasswordLanding(makeParams(token, cookie) as never);

      expect(cookie).toHaveBeenCalledWith(
        'resetPasswordToken',
        token,
        expect.objectContaining({
          httpOnly: true,
          sameSite: 'lax',
          path: '/api/_internal/',
        })
      );
      // No token in the redirect target — it lives only in the cookie.
      expect(result).toEqual({
        status: 302,
        headers: { 'Referrer-Policy': 'no-referrer' },
        redirect: 'https://example.com/new-password',
      });
      expect(result?.redirect).not.toContain(token);
    });

    // The single user-facing message every error case must surface.
    const FRIENDLY_MESSAGE = 'This password reset link is invalid or has expired.';
    const friendlyParam = `message=${encodeURIComponent(FRIENDLY_MESSAGE)}`;

    // The catch logs the real cause server-side; silence it in these tests.
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    afterEach(() => consoleErrorSpy.mockClear());
    afterAll(() => consoleErrorSpy.mockRestore());

    test('redirects with the friendly error and sets no cookie when the token is invalid', async () => {
      mockGetConfig.mockReturnValue('https://example.com');
      mockGetEmailConfig.mockReturnValue({ passwordReset: { redirectUrl: '/new-password' } });
      mockResetTokensFindOne.mockResolvedValue(null);

      const cookie = vi.fn();
      const result = await handleResetPasswordLanding(makeParams('bad-token', cookie) as never);

      expect(cookie).not.toHaveBeenCalled();
      expect(result?.status).toBe(302);
      expect(result?.redirect).toContain('status=error');
      expect(result?.redirect).toContain(friendlyParam);
      expect(result?.redirect).not.toContain('bad-token');
      // Printed once, for the Logs page.
      expect(mockLogError).toHaveBeenCalledWith('Error handling password reset landing:', {
        error: expect.any(Error),
      });
      expect(mockCaptureError).not.toHaveBeenCalled();
    });

    test('redirects with the friendly error when the token is expired', async () => {
      mockGetConfig.mockReturnValue('https://example.com');
      mockGetEmailConfig.mockReturnValue({ passwordReset: { redirectUrl: '/new-password' } });
      mockResetTokensFindOne.mockResolvedValue(
        createMockResetToken({ token: 'expired', expiresAt: new Date(Date.now() - 1000) })
      );

      const cookie = vi.fn();
      const result = await handleResetPasswordLanding(makeParams('expired', cookie) as never);

      expect(cookie).not.toHaveBeenCalled();
      expect(result?.redirect).toContain('status=error');
      expect(result?.redirect).toContain(friendlyParam);
    });

    test('redirects with the friendly error (not a ZodError) when the token is missing', async () => {
      mockGetConfig.mockReturnValue('https://example.com');
      mockGetEmailConfig.mockReturnValue({ passwordReset: { redirectUrl: '/new-password' } });

      const cookie = vi.fn();
      const result = await handleResetPasswordLanding(makeParams(undefined, cookie) as never);

      expect(cookie).not.toHaveBeenCalled();
      expect(result?.redirect).toContain('status=error');
      // The friendly message — NOT the raw ZodError issues array.
      expect(result?.redirect).toContain(friendlyParam);
      expect(result?.redirect).not.toContain('Required');
      expect(result?.redirect).not.toContain('invalid_type');
    });

    test('never derives the redirect from the Host header when _system.site.url is unset', async () => {
      const token = 'valid-landing-token';
      mockGetConfig.mockReturnValue(undefined); // no _system.site.url
      mockGetEmailConfig.mockReturnValue({ passwordReset: { redirectUrl: '/new-password' } });
      mockResetTokensFindOne.mockResolvedValue(
        createMockResetToken({ token, expiresAt: new Date(Date.now() + 1e6) })
      );

      const attackerReq = { protocol: 'https', get: () => 'attacker.example' };
      const result = await handleResetPasswordLanding({
        ...makeParams(token),
        req: attackerReq,
      } as never);

      expect(result?.redirect).toBe('/new-password');
      expect(result?.redirect).not.toContain('attacker.example');
    });

    test('falls back to relative root when both _system.site.url and redirectUrl are unset', async () => {
      const token = 'valid-landing-token';
      mockGetConfig.mockReturnValue(undefined);
      mockGetEmailConfig.mockReturnValue({});
      mockResetTokensFindOne.mockResolvedValue(
        createMockResetToken({ token, expiresAt: new Date(Date.now() + 1e6) })
      );

      const attackerReq = { protocol: 'https', get: () => 'attacker.example' };
      const result = await handleResetPasswordLanding({
        ...makeParams(token),
        req: attackerReq,
      } as never);

      expect(result?.redirect).toBe('/');
      expect(result?.redirect).not.toContain('attacker.example');
    });

    test('never derives the error redirect from the Host header when _system.site.url is unset', async () => {
      mockGetConfig.mockReturnValue(undefined);
      mockGetEmailConfig.mockReturnValue({ passwordReset: { redirectUrl: '/new-password' } });
      mockResetTokensFindOne.mockResolvedValue(null);

      const attackerReq = { protocol: 'https', get: () => 'attacker.example' };
      const result = await handleResetPasswordLanding({
        ...makeParams('bad-token'),
        req: attackerReq,
      } as never);

      expect(result?.status).toBe(302);
      expect(result?.redirect).toBe(`/new-password?status=error&${friendlyParam}`);
      expect(result?.redirect).not.toContain('attacker.example');
    });
  });
});
