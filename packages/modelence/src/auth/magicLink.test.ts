import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { MockedFunction } from 'vitest';
import { ObjectId, MongoServerError } from 'mongodb';
import { createHash as actualCreateHash } from 'crypto';
import type { Context } from '@/methods/types';
import type { Session } from './types';
import type { usersCollection, magicLinkTokensCollection } from './db';

const sha256 = (value: string) => actualCreateHash('sha256').update(value).digest('hex');

type UsersCollection = typeof usersCollection;
type MagicLinkTokensCollection = typeof magicLinkTokensCollection;

const mockUsersFindOne: MockedFunction<UsersCollection['findOne']> = vi.fn();
const mockUsersFindOneAndUpdate: MockedFunction<UsersCollection['findOneAndUpdate']> = vi.fn();
const mockUsersFindOneAndUpsert: MockedFunction<UsersCollection['findOneAndUpsert']> = vi.fn();
const mockTokensInsertOne: MockedFunction<MagicLinkTokensCollection['insertOne']> = vi.fn();
const mockTokensFindOne: MockedFunction<MagicLinkTokensCollection['findOne']> = vi.fn();
const mockTokensFindOneAndDelete: MockedFunction<MagicLinkTokensCollection['findOneAndDelete']> =
  vi.fn();
const mockTokensUpdateMany: MockedFunction<MagicLinkTokensCollection['updateMany']> = vi.fn();
const mockGetEmailConfig = vi.fn();
const mockGetAuthConfig = vi.fn();
const mockHtmlToText: MockedFunction<(html: string) => string> = vi.fn();
const mockValidateEmail: MockedFunction<(email: string) => string> = vi.fn();
const mockRandomBytes = vi.fn();
const mockRandomInt = vi.fn();
const mockTime = { minutes: vi.fn() };
const mockConsumeRateLimit = vi.fn();
const mockGetConfig = vi.fn();
const mockIsDisposableEmail = vi.fn();
const FRESH_AUTH_TOKEN = 'fresh-auth-token';
const mockStartUserSession = vi.fn(async (_previousAuthToken: string | null, userId: unknown) => ({
  authToken: FRESH_AUTH_TOKEN,
  userId,
  expiresAt: new Date(),
}));
const mockSetAuthTokenCookie = vi.fn();
const mockInvalidateAllUserSessions = vi.fn(async (_userId: unknown) => {});
const mockResolveUniqueHandle = vi.fn();
const mockSerializeUserForClient = vi.fn();

const mockLogError = vi.fn();
const mockCaptureError = vi.fn();
vi.doMock('@/telemetry', async () => ({
  ...(await vi.importActual<typeof import('@/telemetry')>('@/telemetry')),
  logError: mockLogError,
  captureError: mockCaptureError,
}));

vi.doMock('./session', () => ({
  startUserSession: mockStartUserSession,
  setAuthTokenCookie: mockSetAuthTokenCookie,
  invalidateAllUserSessions: mockInvalidateAllUserSessions,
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
    findOneAndUpdate: mockUsersFindOneAndUpdate,
    findOneAndUpsert: mockUsersFindOneAndUpsert,
  },
  magicLinkTokensCollection: {
    insertOne: mockTokensInsertOne,
    findOne: mockTokensFindOne,
    findOneAndDelete: mockTokensFindOneAndDelete,
    updateMany: mockTokensUpdateMany,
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
}));

vi.doMock('./disposableEmails', () => ({
  isDisposableEmail: mockIsDisposableEmail,
}));

vi.doMock('./utils', async () => ({
  setQueryParams: (await vi.importActual<typeof import('./utils')>('./utils')).setQueryParams,
  fireAuthHook: (await vi.importActual<typeof import('./utils')>('./utils')).fireAuthHook,
  resolveUrl: (baseUrl: string, configuredUrl?: string) => {
    if (!configuredUrl) return baseUrl;
    if (configuredUrl.startsWith('http://') || configuredUrl.startsWith('https://')) {
      return configuredUrl;
    }
    return `${baseUrl}${configuredUrl.startsWith('/') ? '' : '/'}${configuredUrl}`;
  },
  resolveUniqueHandle: mockResolveUniqueHandle,
  serializeUserForClient: mockSerializeUserForClient,
  isDuplicateEmailError: (error: unknown) =>
    error instanceof MongoServerError &&
    error.code === 11000 &&
    typeof error.keyPattern === 'object' &&
    error.keyPattern !== null &&
    'emails.address' in error.keyPattern,
}));

vi.doMock('crypto', () => ({
  randomBytes: mockRandomBytes,
  randomInt: mockRandomInt,
  // tokenHash.ts (imported transitively) needs the real createHash.
  createHash: actualCreateHash,
}));

vi.doMock('@/time', () => ({
  time: mockTime,
}));

const magicLinkModule = await import('./magicLink');
const {
  handleSendMagicLink,
  handleMagicLinkLanding,
  handleLoginWithMagicLink,
  handleLoginWithOneTimeCode,
} = magicLinkModule;

const createSession = (overrides: Partial<Session> = {}): Session => ({
  authToken: 'session-auth-token',
  expiresAt: new Date(Date.now() + 1e7),
  userId: null,
  ...overrides,
});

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

const createLoginContext = ({
  cookieToken,
  session = createSession(),
  connectionInfo = {},
}: {
  cookieToken?: string;
  session?: Session;
  connectionInfo?: Context['connectionInfo'];
} = {}) => {
  const clearCookie = vi.fn();
  const cookie = vi.fn();
  const context = {
    ...createContext({ session, connectionInfo }),
    req: { cookies: cookieToken === undefined ? {} : { magicLinkToken: cookieToken } },
    res: { clearCookie, cookie },
  };
  return { context: context as never as Context, clearCookie };
};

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
    authMethods: overrides.authMethods ?? {},
  }) as Awaited<ReturnType<UsersCollection['findOne']>>;

const createMockToken = (
  overrides: Partial<{
    _id: ObjectId;
    email: string;
    token: string;
    code: string;
    attempts: number;
    expiresAt: Date;
    createdAt: Date;
  }> = {}
) =>
  ({
    _id: overrides._id ?? new ObjectId(),
    email: overrides.email ?? 'user@example.com',
    token: overrides.token ?? 'token123',
    code: overrides.code ?? sha256('482193'),
    attempts: overrides.attempts ?? 0,
    expiresAt: overrides.expiresAt ?? new Date(Date.now() + 1000000),
    createdAt: overrides.createdAt ?? new Date(),
  }) as Awaited<ReturnType<MagicLinkTokensCollection['findOne']>>;

const GENERIC_RESPONSE = {
  success: true,
  message: 'If this email can be used to sign in, a link has been sent',
};

describe('auth/magicLink', () => {
  const mockEmailProvider = {
    sendEmail: vi.fn(async (_message: unknown) => {}),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetEmailConfig.mockReturnValue({
      provider: mockEmailProvider,
      from: 'test@example.com',
      magicLink: {
        subject: 'Your sign-in link',
        redirectUrl: '/auth/magic-link',
      },
    });
    // magicLink enabled with signup allowed by default; individual tests
    // override this to exercise the allowSignup=false default.
    mockGetAuthConfig.mockReturnValue({ magicLink: { enabled: true, allowSignup: true } });
    mockConsumeRateLimit.mockResolvedValue(undefined as never);
    mockHtmlToText.mockImplementation((html: string) => html.replace(/<[^>]*>/g, ''));
    mockTime.minutes.mockReturnValue(900000); // 15 minutes in ms
    mockIsDisposableEmail.mockResolvedValue(false as never);
    mockRandomInt.mockReturnValue(482193);
    mockSerializeUserForClient.mockImplementation((userDoc: { _id: unknown; handle: string }) => ({
      id: userDoc._id,
      handle: userDoc.handle,
    }));
    // _system.site.url configured by default
    mockGetConfig.mockReturnValue('https://example.com');
    // Individual tests that care about the post-update doc override this;
    // null exercises the defensive fallback to the pre-update doc.
    mockUsersFindOneAndUpdate.mockResolvedValue(null);
    // Default the atomic find-or-create to a plain existing-user login; the
    // login/signup tests override it per case.
    mockUsersFindOneAndUpsert.mockResolvedValue({
      doc: createMockUser(),
      isNew: false,
    } as never);
  });

  describe('handleSendMagicLink', () => {
    test('throws when magic link auth is not enabled', async () => {
      mockGetAuthConfig.mockReturnValue({});

      await expect(
        handleSendMagicLink({ email: 'user@example.com' }, createContext())
      ).rejects.toThrow('Magic link authentication is not enabled');

      expect(mockTokensInsertOne).not.toHaveBeenCalled();
      expect(mockEmailProvider.sendEmail).not.toHaveBeenCalled();
    });

    test('checks rate limits (ip and email) before sending email', async () => {
      const email = 'user@example.com';
      const ip = '127.0.0.1';

      mockValidateEmail.mockReturnValue(email);
      mockUsersFindOne.mockResolvedValue(null);
      mockRandomBytes.mockReturnValue({ toString: () => 'token' });

      await handleSendMagicLink({ email }, createContext({ connectionInfo: { ip } }));

      expect(mockConsumeRateLimit).toHaveBeenCalledWith({
        bucket: 'magicLink',
        type: 'ip',
        value: ip,
      });
      expect(mockConsumeRateLimit).toHaveBeenCalledWith({
        bucket: 'magicLink',
        type: 'email',
        value: email,
      });
    });

    test('sends a link for an unknown email (signup case) and returns generic response', async () => {
      const email = 'newuser@example.com';
      const rawToken = 'newusertoken';

      mockValidateEmail.mockReturnValue(email);
      mockUsersFindOne.mockResolvedValue(null);
      mockRandomBytes.mockReturnValue({ toString: () => rawToken });

      const result = await handleSendMagicLink({ email }, createContext());

      // Token and code are stored hashed at rest, never as the raw values.
      expect(mockTokensInsertOne).toHaveBeenCalledWith({
        email,
        token: sha256(rawToken),
        code: sha256('482193'),
        attempts: 0,
        createdAt: expect.any(Date),
        expiresAt: expect.any(Date),
      });
      // Email links to the server landing route carrying the raw token, not the SPA page.
      expect(mockEmailProvider.sendEmail).toHaveBeenCalledWith({
        to: email,
        from: 'test@example.com',
        subject: 'Your sign-in link',
        text: expect.any(String),
        html: expect.stringContaining(
          `https://example.com/api/_internal/auth/magic-link?token=${rawToken}`
        ),
      });
      // The default template renders the typed one-time code alongside the link.
      expect(mockEmailProvider.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({ html: expect.stringContaining('482193') })
      );
      expect(result).toEqual(GENERIC_RESPONSE);
    });

    test('skips sending for an unknown email when signup is not allowed (generic response)', async () => {
      mockGetAuthConfig.mockReturnValue({ magicLink: { enabled: true } });
      mockValidateEmail.mockReturnValue('newuser@example.com');
      mockUsersFindOne.mockResolvedValue(null);

      const result = await handleSendMagicLink({ email: 'newuser@example.com' }, createContext());

      // Anti-enumeration: same response as the known-email case, but no token
      // is created and no email is sent for the unknown address.
      expect(mockTokensInsertOne).not.toHaveBeenCalled();
      expect(mockEmailProvider.sendEmail).not.toHaveBeenCalled();
      expect(result).toEqual(GENERIC_RESPONSE);
    });

    test('still sends a link for an existing user when signup is not allowed', async () => {
      mockGetAuthConfig.mockReturnValue({ magicLink: { enabled: true } });
      const email = 'user@example.com';
      mockValidateEmail.mockReturnValue(email);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({ emails: [{ address: email, verified: true }], status: 'active' })
      );
      mockRandomBytes.mockReturnValue({ toString: () => 'token' });

      const result = await handleSendMagicLink({ email }, createContext());

      expect(mockEmailProvider.sendEmail).toHaveBeenCalled();
      expect(result).toEqual(GENERIC_RESPONSE);
    });

    test('sends a link for an existing active user and returns the same generic response', async () => {
      const email = 'user@example.com';

      mockValidateEmail.mockReturnValue(email);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({ emails: [{ address: email, verified: true }], status: 'active' })
      );
      mockRandomBytes.mockReturnValue({ toString: () => 'token' });

      const result = await handleSendMagicLink({ email }, createContext());

      expect(mockEmailProvider.sendEmail).toHaveBeenCalled();
      // Anti-enumeration: identical response for known and unknown emails.
      expect(result).toEqual(GENERIC_RESPONSE);
    });

    test('silently skips sending for a disabled user (generic response, no email)', async () => {
      const email = 'disabled@example.com';

      mockValidateEmail.mockReturnValue(email);
      mockUsersFindOne.mockResolvedValue(
        createMockUser({ emails: [{ address: email, verified: true }], status: 'disabled' })
      );

      const result = await handleSendMagicLink({ email }, createContext());

      expect(mockTokensInsertOne).not.toHaveBeenCalled();
      expect(mockEmailProvider.sendEmail).not.toHaveBeenCalled();
      expect(result).toEqual(GENERIC_RESPONSE);
    });

    test('throws when email provider is not configured', async () => {
      const email = 'user@example.com';

      mockValidateEmail.mockReturnValue(email);
      mockGetEmailConfig.mockReturnValue({ provider: null });

      await expect(handleSendMagicLink({ email }, createContext())).rejects.toThrow(
        'Email provider is not configured'
      );
    });

    test('throws (no token stored) when the from address is not configured', async () => {
      const email = 'user@example.com';

      mockValidateEmail.mockReturnValue(email);
      // Provider present but no `from` — must fail loudly rather than fall
      // back to a Modelence-domain sender (wrong branding, fails SPF/DKIM).
      mockGetEmailConfig.mockReturnValue({ provider: mockEmailProvider });

      await expect(handleSendMagicLink({ email }, createContext())).rejects.toThrow(
        'Email `from` address is not configured'
      );

      // Preflight: caught before the token is stored or any email attempted.
      expect(mockTokensInsertOne).not.toHaveBeenCalled();
      expect(mockEmailProvider.sendEmail).not.toHaveBeenCalled();
    });

    test('rejects disposable email addresses', async () => {
      const email = 'user@disposable.example';

      mockValidateEmail.mockReturnValue(email);
      mockIsDisposableEmail.mockResolvedValue(true as never);

      await expect(handleSendMagicLink({ email }, createContext())).rejects.toThrow(
        'Please use a permanent email address'
      );

      expect(mockTokensInsertOne).not.toHaveBeenCalled();
      expect(mockEmailProvider.sendEmail).not.toHaveBeenCalled();
    });

    test('throws (no email sent) when _system.site.url is not configured', async () => {
      const email = 'user@example.com';

      mockGetConfig.mockReturnValue(undefined); // no _system.site.url
      mockValidateEmail.mockReturnValue(email);
      mockUsersFindOne.mockResolvedValue(null);
      mockRandomBytes.mockReturnValue({ toString: () => 'tok' });

      await expect(
        // A request-derived base URL is present but must NOT be used as a
        // fallback: it comes from the Host header, which an attacker controls,
        // and the emailed link is a login credential (link poisoning).
        handleSendMagicLink(
          { email },
          createContext({ connectionInfo: { baseUrl: 'https://attacker.example' } })
        )
      ).rejects.toThrow(/site\.url|MODELENCE_SITE_URL/);

      // A broken link must never be emailed.
      expect(mockEmailProvider.sendEmail).not.toHaveBeenCalled();
      // The misconfiguration is caught before the token is generated, so no
      // orphaned (unsendable) token doc is left behind.
      expect(mockTokensInsertOne).not.toHaveBeenCalled();
    });

    test('uses custom email template when provided', async () => {
      const email = 'user@example.com';
      const rawToken = 'customtoken';
      type TemplateProps = { email: string; magicLinkUrl: string; code: string; name: string };
      // Custom templates receive both credentials and can render either or both.
      const customTemplate = ({ email: templateEmail, magicLinkUrl, code }: TemplateProps) =>
        `<p>Custom: ${templateEmail} - ${magicLinkUrl} - ${code}</p>`;

      mockValidateEmail.mockReturnValue(email);
      mockGetEmailConfig.mockReturnValue({
        provider: mockEmailProvider,
        from: 'test@example.com',
        magicLink: {
          subject: 'Your sign-in link',
          template: customTemplate,
          redirectUrl: '/auth/magic-link',
        },
      });
      mockUsersFindOne.mockResolvedValue(null);
      mockRandomBytes.mockReturnValue({ toString: () => rawToken });

      await handleSendMagicLink({ email }, createContext());

      expect(mockEmailProvider.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          html: `<p>Custom: ${email} - https://example.com/api/_internal/auth/magic-link?token=${rawToken} - 482193</p>`,
        })
      );
    });

    test('sets token expiry to 15 minutes from now', async () => {
      const email = 'user@example.com';
      const fifteenMinutesMs = 900000;

      mockValidateEmail.mockReturnValue(email);
      mockUsersFindOne.mockResolvedValue(null);
      mockRandomBytes.mockReturnValue({ toString: () => 'token' });

      await handleSendMagicLink({ email }, createContext());

      const call = mockTokensInsertOne.mock.calls[0]?.[0] as {
        expiresAt: Date;
        createdAt: Date;
      };
      expect(call.expiresAt.getTime() - call.createdAt.getTime()).toBe(fifteenMinutesMs);
    });
  });

  describe('handleMagicLinkLanding', () => {
    // `req` carries a Host header on purpose: the handler must never read it
    // (Host is attacker-controlled), so the redirect assertions below double
    // as proof that the request-derived base URL is ignored.
    const makeParams = (token: string | undefined, cookie = vi.fn()) => ({
      query: token === undefined ? {} : { token },
      res: { cookie },
      req: { protocol: 'https', get: () => 'attacker.example' },
    });

    // The catch logs the real cause server-side; silence it in these tests.
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    afterEach(() => consoleErrorSpy.mockClear());
    afterAll(() => consoleErrorSpy.mockRestore());

    test('sets an httpOnly cookie and redirects to the tokenless SPA page when valid', async () => {
      const token = 'valid-landing-token';
      mockTokensFindOne.mockResolvedValue(
        createMockToken({ token, expiresAt: new Date(Date.now() + 1e6) })
      );

      const cookie = vi.fn();
      const result = await handleMagicLinkLanding(makeParams(token, cookie) as never);

      // Lookup is keyed by the hashed token.
      expect(mockTokensFindOne).toHaveBeenCalledWith({ token: sha256(token) });
      expect(cookie).toHaveBeenCalledWith(
        'magicLinkToken',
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
        redirect: 'https://example.com/auth/magic-link',
      });
      expect(result?.redirect).not.toContain(token);
      // The token must NOT be consumed by the GET: email scanners prefetch
      // links, and the single-use claim happens in the login mutation.
      expect(mockTokensFindOneAndDelete).not.toHaveBeenCalled();
    });

    const FRIENDLY_MESSAGE = 'This sign-in link is invalid or has expired.';
    const friendlyParam = `message=${encodeURIComponent(FRIENDLY_MESSAGE)}`;

    test('redirects with the friendly error and sets no cookie when the token is invalid', async () => {
      mockTokensFindOne.mockResolvedValue(null);

      const cookie = vi.fn();
      const result = await handleMagicLinkLanding(makeParams('bad-token', cookie) as never);

      expect(cookie).not.toHaveBeenCalled();
      expect(result?.status).toBe(302);
      expect(result?.redirect).toContain('status=error');
      expect(result?.redirect).toContain(friendlyParam);
      expect(result?.redirect).not.toContain('bad-token');
      // Printed once, for the Logs page.
      expect(mockLogError).toHaveBeenCalledWith('Error handling magic link landing:', {
        error: expect.any(Error),
      });
      expect(mockCaptureError).not.toHaveBeenCalled();
    });

    test('redirects with the friendly error when the token is expired', async () => {
      mockTokensFindOne.mockResolvedValue(
        createMockToken({ token: 'expired', expiresAt: new Date(Date.now() - 1000) })
      );

      const cookie = vi.fn();
      const result = await handleMagicLinkLanding(makeParams('expired', cookie) as never);

      expect(cookie).not.toHaveBeenCalled();
      expect(result?.redirect).toContain('status=error');
      expect(result?.redirect).toContain(friendlyParam);
    });

    test('redirects with the friendly error (not a ZodError) when the token is missing', async () => {
      const cookie = vi.fn();
      const result = await handleMagicLinkLanding(makeParams(undefined, cookie) as never);

      expect(cookie).not.toHaveBeenCalled();
      expect(result?.redirect).toContain('status=error');
      expect(result?.redirect).toContain(friendlyParam);
      expect(result?.redirect).not.toContain('invalid_type');
    });

    test('never derives the redirect from the Host header when _system.site.url is unset', async () => {
      const token = 'valid-landing-token';
      mockGetConfig.mockReturnValue(undefined); // no _system.site.url
      mockTokensFindOne.mockResolvedValue(
        createMockToken({ token, expiresAt: new Date(Date.now() + 1e6) })
      );

      const result = await handleMagicLinkLanding(makeParams(token) as never);

      // Same-origin relative redirect — the attacker-controlled Host header
      // from `makeParams` must not appear.
      expect(result?.redirect).toBe('/auth/magic-link');
      expect(result?.redirect).not.toContain('attacker.example');
    });
  });

  describe('handleLoginWithMagicLink', () => {
    test('throws when the session is not initialized', async () => {
      const { context } = createLoginContext({ cookieToken: 'token' });
      (context as { session: null }).session = null;

      await expect(handleLoginWithMagicLink({}, context)).rejects.toThrow(
        'Session is not initialized'
      );
    });

    test('throws ValidationError and clears cookie when user is already authenticated', async () => {
      const { context, clearCookie } = createLoginContext({ cookieToken: 'attacker-token' });
      context.user = {
        id: '507f1f77bcf86cd799439099',
        handle: 'existinguser',
        roles: [],
        hasRole: () => false,
        requireRole: () => {},
      };

      let thrown: unknown;
      try {
        await handleLoginWithMagicLink({}, context);
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).name).toBe('ValidationError');
      expect((thrown as Error).message).toBe('User is already authenticated');
      expect((thrown as { code?: string }).code).toBe('ALREADY_AUTHENTICATED');
      expect(clearCookie).toHaveBeenCalledWith('magicLinkToken', {
        httpOnly: true,
        secure: false,
        sameSite: 'lax',
        path: '/api/_internal/',
      });
      expect(mockTokensFindOne).not.toHaveBeenCalled();
      expect(mockTokensFindOneAndDelete).not.toHaveBeenCalled();
      expect(mockStartUserSession).not.toHaveBeenCalled();
      expect(mockSetAuthTokenCookie).not.toHaveBeenCalled();
    });

    test('throws when magic link auth is not enabled', async () => {
      mockGetAuthConfig.mockReturnValue({});
      const { context } = createLoginContext({ cookieToken: 'token' });

      await expect(handleLoginWithMagicLink({}, context)).rejects.toThrow(
        'Magic link authentication is not enabled'
      );
    });

    test('throws when the cookie is missing', async () => {
      const { context } = createLoginContext();

      await expect(handleLoginWithMagicLink({}, context)).rejects.toThrow();

      expect(mockTokensFindOne).not.toHaveBeenCalled();
    });

    test('throws and clears the cookie when the token is not found', async () => {
      mockTokensFindOne.mockResolvedValue(null);
      const { context, clearCookie } = createLoginContext({ cookieToken: 'unknown-token' });

      await expect(handleLoginWithMagicLink({}, context)).rejects.toThrow(
        'Invalid or expired code or magic link'
      );

      expect(mockTokensFindOne).toHaveBeenCalledWith({ token: sha256('unknown-token') });
      expect(clearCookie).toHaveBeenCalledWith('magicLinkToken', {
        httpOnly: true,
        secure: false,
        sameSite: 'lax',
        path: '/api/_internal/',
      });
      expect(mockStartUserSession).not.toHaveBeenCalled();
    });

    test('deletes the token and throws when it is expired', async () => {
      const expiredDoc = createMockToken({ expiresAt: new Date(Date.now() - 1000) });
      mockTokensFindOne.mockResolvedValue(expiredDoc);
      mockTokensFindOneAndDelete.mockResolvedValue(expiredDoc);
      const { context, clearCookie } = createLoginContext({ cookieToken: 'expired-token' });

      await expect(handleLoginWithMagicLink({}, context)).rejects.toThrow(
        'Code or magic link has expired'
      );

      expect(mockTokensFindOneAndDelete).toHaveBeenCalledWith({ _id: expiredDoc!._id });
      expect(clearCookie).toHaveBeenCalled();
      expect(mockStartUserSession).not.toHaveBeenCalled();
    });

    describe('existing user (login branch)', () => {
      test('logs in an existing user, marks the email verified, and consumes the token', async () => {
        const email = 'user@example.com';
        const userId = new ObjectId();
        const onAfterLogin = vi.fn();
        const onAfterSignup = vi.fn();
        mockGetAuthConfig.mockReturnValue({
          magicLink: { enabled: true, allowSignup: true },
          onAfterLogin,
          onAfterSignup,
        });

        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        // An existing account whose email is not yet verified (e.g. a prior
        // password signup) — clicking the link verifies it.
        const unverifiedDoc = createMockUser({
          _id: userId,
          emails: [{ address: email, verified: false }],
          authMethods: { password: { hash: 'hash' } },
        });
        const verifiedDoc = createMockUser({
          _id: userId,
          emails: [{ address: email, verified: true }],
          authMethods: {},
        });
        // Pre-gate lookup (signup enabled) finds the existing user, so the
        // signup side effects are skipped.
        mockUsersFindOne.mockResolvedValue(unverifiedDoc);
        // Atomic find-or-create returns the existing account as a login.
        mockUsersFindOneAndUpsert.mockResolvedValue({ doc: unverifiedDoc, isNew: false } as never);
        mockUsersFindOneAndUpdate.mockResolvedValue(verifiedDoc);

        const session = createSession();
        const { context, clearCookie } = createLoginContext({ cookieToken: 'raw-token', session });

        const result = await handleLoginWithMagicLink({}, context);

        // Single-use claim by _id at the commit point.
        expect(mockTokensFindOneAndDelete).toHaveBeenCalledWith({ _id: tokenDoc!._id });
        // Find-or-create keyed on the email via $elemMatch (avoids the upsert
        // field-path conflict) with the shared collation. Upsert is false here:
        // the pre-gate saw an existing account so no handle was resolved, and
        // an insert without a handle is refused. The account exists, so the
        // find matches and upsert being off is irrelevant to the outcome.
        expect(mockUsersFindOneAndUpsert).toHaveBeenCalledWith(
          { emails: { $elemMatch: { address: email } } },
          expect.any(Object),
          { upsert: false, collation: { locale: 'en', strength: 2 } }
        );
        // Clicking the link proves address ownership. The write uses the same
        // strength-2 collation as the lookups: the stored address may keep its
        // original casing (e.g. OAuth-created accounts) while tokenDoc.email
        // is lowercased, and without the collation the positional update
        // would silently match nothing.
        expect(mockUsersFindOneAndUpdate).toHaveBeenCalledWith(
          {
            _id: userId,
            status: { $nin: ['deleted', 'disabled'] },
            emails: { $elemMatch: { address: email, verified: { $ne: true } } },
          },
          { $set: { 'emails.$.verified': true, authMethods: {} } },
          { collation: { locale: 'en', strength: 2 }, returnDocument: 'after' }
        );
        expect(mockStartUserSession).toHaveBeenCalledWith(session.authToken, userId);
        expect(mockSetAuthTokenCookie).toHaveBeenCalledWith(context.res, FRESH_AUTH_TOKEN);
        expect(onAfterLogin).toHaveBeenCalledWith(
          expect.objectContaining({
            provider: 'magicLink',
            user: verifiedDoc,
            session: expect.objectContaining({ authToken: FRESH_AUTH_TOKEN }),
          })
        );
        expect(clearCookie).toHaveBeenCalled();
        expect(result).toEqual({
          user: { id: userId, handle: 'testuser' },
          session: { authToken: FRESH_AUTH_TOKEN },
        });
        // A pre-existing account is a login, never a signup.
        expect(onAfterSignup).not.toHaveBeenCalled();
      });

      test('fires onAfterEmailVerification only when the email was unverified', async () => {
        const email = 'user@example.com';
        const onAfterEmailVerification = vi.fn();
        mockGetAuthConfig.mockReturnValue({
          magicLink: { enabled: true, allowSignup: true },
          onAfterEmailVerification,
        });

        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        const unverifiedDoc = createMockUser({ emails: [{ address: email, verified: false }] });
        const verifiedDoc = createMockUser({ emails: [{ address: email, verified: true }] });
        // Pre-gate finds the existing (unverified) user.
        mockUsersFindOne.mockResolvedValue(unverifiedDoc);
        mockUsersFindOneAndUpsert.mockResolvedValue({ doc: unverifiedDoc, isNew: false } as never);
        mockUsersFindOneAndUpdate.mockResolvedValue(verifiedDoc);

        const { context } = createLoginContext({ cookieToken: 'raw-token' });
        await handleLoginWithMagicLink({}, context);

        expect(onAfterEmailVerification).toHaveBeenCalledWith(
          expect.objectContaining({ provider: 'magicLink' })
        );
      });

      describe('pre-registered unverified account', () => {
        // Anyone can password-sign-up an address they don't own; the account
        // sits unverified with the signer's credentials. The magic link is the
        // first proof of ownership, so nothing attached before it may survive.
        const setupPreRegisteredAccount = (email: string, userId: ObjectId) => {
          const tokenDoc = createMockToken({ email });
          mockTokensFindOne.mockResolvedValue(tokenDoc);
          mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
          const attackerDoc = createMockUser({
            _id: userId,
            emails: [{ address: email, verified: false }],
            authMethods: {
              password: { hash: 'attacker-hash' },
              google: { id: 'attacker-google-id' },
              github: { id: 'attacker-github-id' },
            },
          });
          const claimedDoc = createMockUser({
            _id: userId,
            emails: [{ address: email, verified: true }],
            authMethods: {},
          });
          mockUsersFindOne.mockResolvedValue(attackerDoc);
          mockUsersFindOneAndUpsert.mockResolvedValue({ doc: attackerDoc, isNew: false } as never);
          mockUsersFindOneAndUpdate.mockResolvedValue(claimedDoc);
          return { claimedDoc };
        };

        test('removes every auth method attached before the email was verified', async () => {
          const email = 'victim@example.com';
          const userId = new ObjectId();
          setupPreRegisteredAccount(email, userId);

          const { context } = createLoginContext({ cookieToken: 'raw-token' });
          await handleLoginWithMagicLink({}, context);

          // Password and linked OAuth providers are wiped in the same atomic
          // write that marks the email verified.
          expect(mockUsersFindOneAndUpdate).toHaveBeenCalledTimes(1);
          expect(mockUsersFindOneAndUpdate).toHaveBeenCalledWith(
            {
              _id: userId,
              status: { $nin: ['deleted', 'disabled'] },
              emails: { $elemMatch: { address: email, verified: { $ne: true } } },
            },
            { $set: { 'emails.$.verified': true, authMethods: {} } },
            { collation: { locale: 'en', strength: 2 }, returnDocument: 'after' }
          );
        });

        test('ends every existing session before starting the new one', async () => {
          const email = 'victim@example.com';
          const userId = new ObjectId();
          setupPreRegisteredAccount(email, userId);

          const session = createSession();
          const { context } = createLoginContext({ cookieToken: 'raw-token', session });
          await handleLoginWithMagicLink({}, context);

          expect(mockInvalidateAllUserSessions).toHaveBeenCalledWith(userId);
          expect(mockStartUserSession).toHaveBeenCalledWith(session.authToken, userId);
          // Order matters: invalidating after would delete the fresh session too.
          expect(mockInvalidateAllUserSessions.mock.invocationCallOrder[0]).toBeLessThan(
            mockStartUserSession.mock.invocationCallOrder[0]
          );
        });

        test('hooks and the response see the claimed doc without the stale credentials', async () => {
          const email = 'victim@example.com';
          const userId = new ObjectId();
          const onAfterLogin = vi.fn();
          mockGetAuthConfig.mockReturnValue({
            magicLink: { enabled: true, allowSignup: true },
            onAfterLogin,
          });
          const { claimedDoc } = setupPreRegisteredAccount(email, userId);

          const { context } = createLoginContext({ cookieToken: 'raw-token' });
          await handleLoginWithMagicLink({}, context);

          expect(onAfterLogin).toHaveBeenCalledWith(expect.objectContaining({ user: claimedDoc }));
          expect(mockSerializeUserForClient).toHaveBeenCalledWith(claimedDoc);
        });

        test('applies to the one-time code path too', async () => {
          const email = 'victim@example.com';
          const userId = new ObjectId();
          mockValidateEmail.mockReturnValue(email);
          setupPreRegisteredAccount(email, userId);

          const session = createSession();
          await handleLoginWithOneTimeCode({ email, code: '482193' }, createContext({ session }));

          expect(mockUsersFindOneAndUpdate).toHaveBeenCalledWith(
            {
              _id: userId,
              status: { $nin: ['deleted', 'disabled'] },
              emails: { $elemMatch: { address: email, verified: { $ne: true } } },
            },
            { $set: { 'emails.$.verified': true, authMethods: {} } },
            { collation: { locale: 'en', strength: 2 }, returnDocument: 'after' }
          );
          expect(mockInvalidateAllUserSessions).toHaveBeenCalledWith(userId);
        });

        test('an already-verified account keeps its auth methods and other sessions', async () => {
          const email = 'user@example.com';
          const tokenDoc = createMockToken({ email });
          mockTokensFindOne.mockResolvedValue(tokenDoc);
          mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
          const verifiedDoc = createMockUser({
            emails: [{ address: email, verified: true }],
            authMethods: { password: { hash: 'owner-hash' }, google: { id: 'owner-google-id' } },
          });
          mockUsersFindOne.mockResolvedValue(verifiedDoc);
          mockUsersFindOneAndUpsert.mockResolvedValue({ doc: verifiedDoc, isNew: false } as never);

          const { context } = createLoginContext({ cookieToken: 'raw-token' });
          await handleLoginWithMagicLink({}, context);

          // The owner already proved the address; signing in from another
          // device must not log them out everywhere or drop their password.
          expect(mockUsersFindOneAndUpdate).not.toHaveBeenCalled();
          expect(mockInvalidateAllUserSessions).not.toHaveBeenCalled();
          expect(mockStartUserSession).toHaveBeenCalled();
        });

        test('keeps what a concurrent verification set up when it proved ownership first', async () => {
          // Read unverified, but a verification link or password reset verified
          // the address before this claim ran: the guarded write matches nothing.
          const email = 'user@example.com';
          const userId = new ObjectId();
          const onAfterEmailVerification = vi.fn();
          const onAfterLogin = vi.fn();
          mockGetAuthConfig.mockReturnValue({
            magicLink: { enabled: true, allowSignup: true },
            onAfterEmailVerification,
            onAfterLogin,
          });
          const tokenDoc = createMockToken({ email });
          mockTokensFindOne.mockResolvedValue(tokenDoc);
          mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
          const staleDoc = createMockUser({
            _id: userId,
            emails: [{ address: email, verified: false }],
          });
          const ownerDoc = createMockUser({
            _id: userId,
            emails: [{ address: email, verified: true }],
            authMethods: { password: { hash: 'owner-hash' } },
          });
          mockUsersFindOne.mockResolvedValueOnce(staleDoc).mockResolvedValue(ownerDoc);
          mockUsersFindOneAndUpsert.mockResolvedValue({ doc: staleDoc, isNew: false } as never);
          mockUsersFindOneAndUpdate.mockResolvedValue(null);

          const { context } = createLoginContext({ cookieToken: 'raw-token' });
          await handleLoginWithMagicLink({}, context);

          // The owner's sessions survive, and the verification was theirs to report.
          expect(mockInvalidateAllUserSessions).not.toHaveBeenCalled();
          expect(onAfterEmailVerification).not.toHaveBeenCalled();
          // Hooks and the response see the current doc, not the stale read.
          expect(onAfterLogin).toHaveBeenCalledWith(expect.objectContaining({ user: ownerDoc }));
          expect(mockSerializeUserForClient).toHaveBeenCalledWith(ownerDoc);
        });

        test.each(['disabled', 'deleted'] as const)(
          'rejects when claimUnverifiedEmail returns null because account became %s',
          async (inactiveStatus) => {
            const email = 'user@example.com';
            const userId = new ObjectId();
            const onAfterEmailVerification = vi.fn();
            const onAfterLogin = vi.fn();
            const onLoginError = vi.fn();
            mockGetAuthConfig.mockReturnValue({
              magicLink: { enabled: true, allowSignup: true },
              onAfterEmailVerification,
              onAfterLogin,
              onLoginError,
            });
            const tokenDoc = createMockToken({ email });
            mockTokensFindOne.mockResolvedValue(tokenDoc);
            mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
            const staleDoc = createMockUser({
              _id: userId,
              emails: [{ address: email, verified: false }],
            });
            const inactiveDoc = createMockUser({
              _id: userId,
              status: inactiveStatus,
              emails: inactiveStatus === 'deleted' ? [] : [{ address: email, verified: false }],
            });
            mockUsersFindOne.mockResolvedValueOnce(staleDoc).mockResolvedValueOnce(inactiveDoc);
            mockUsersFindOneAndUpsert.mockResolvedValue({ doc: staleDoc, isNew: false } as never);
            mockUsersFindOneAndUpdate.mockResolvedValue(null);

            const { context, clearCookie } = createLoginContext({ cookieToken: 'raw-token' });

            await expect(handleLoginWithMagicLink({}, context)).rejects.toThrow(
              'User account is not active'
            );

            expect(clearCookie).toHaveBeenCalled();
            expect(mockStartUserSession).not.toHaveBeenCalled();
            expect(onAfterEmailVerification).not.toHaveBeenCalled();
            expect(onAfterLogin).not.toHaveBeenCalled();
            expect(onLoginError).toHaveBeenCalledWith(
              expect.objectContaining({
                provider: 'magicLink',
                error: expect.objectContaining({ message: 'User account is not active' }),
              })
            );
          }
        );
      });

      test('hooks receive the post-verification doc, not the stale pre-update snapshot', async () => {
        const email = 'user@example.com';
        const userId = new ObjectId();
        const onAfterEmailVerification = vi.fn();
        const onAfterLogin = vi.fn();
        mockGetAuthConfig.mockReturnValue({
          magicLink: { enabled: true, allowSignup: true },
          onAfterEmailVerification,
          onAfterLogin,
        });

        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        // The stored address differs in casing from the lowercased token email —
        // the collated write must still match, and the hooks must see the
        // returned (verified) doc rather than this stale one.
        const staleUserDoc = createMockUser({
          _id: userId,
          emails: [{ address: 'User@Example.com', verified: false }],
        });
        const verifiedUserDoc = createMockUser({
          _id: userId,
          emails: [{ address: 'User@Example.com', verified: true }],
        });
        mockUsersFindOne.mockResolvedValue(staleUserDoc);
        mockUsersFindOneAndUpsert.mockResolvedValue({ doc: staleUserDoc, isNew: false } as never);
        mockUsersFindOneAndUpdate.mockResolvedValue(verifiedUserDoc);

        const { context } = createLoginContext({ cookieToken: 'raw-token' });
        await handleLoginWithMagicLink({}, context);

        expect(onAfterEmailVerification).toHaveBeenCalledWith(
          expect.objectContaining({ user: verifiedUserDoc })
        );
        expect(onAfterLogin).toHaveBeenCalledWith(
          expect.objectContaining({ user: verifiedUserDoc })
        );
      });

      test('a failing notify-only hook does not fail the login or leak an unhandled rejection', async () => {
        const email = 'user@example.com';
        // An async hook that rejects (would be an unhandled promise rejection
        // if fired without .catch) and a sync hook that throws.
        const onAfterEmailVerification = vi.fn().mockRejectedValue(new Error('async hook boom'));
        const onAfterLogin = vi.fn(() => {
          throw new Error('sync hook boom');
        });
        mockGetAuthConfig.mockReturnValue({
          magicLink: { enabled: true, allowSignup: true },
          onAfterEmailVerification,
          onAfterLogin,
        });
        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        const unverifiedDoc = createMockUser({ emails: [{ address: email, verified: false }] });
        mockUsersFindOne.mockResolvedValue(unverifiedDoc);
        mockUsersFindOneAndUpsert.mockResolvedValue({ doc: unverifiedDoc, isNew: false } as never);
        mockUsersFindOneAndUpdate.mockResolvedValue(
          createMockUser({ _id: unverifiedDoc!._id, emails: [{ address: email, verified: true }] })
        );

        const { context, clearCookie } = createLoginContext({ cookieToken: 'raw-token' });

        // The login itself must succeed despite both hooks failing.
        const result = await handleLoginWithMagicLink({}, context);
        expect(result.session).toBeDefined();
        expect(clearCookie).toHaveBeenCalled();

        // Drain the microtask queue so the rejected hook promise settles
        // through fireAuthHook's .catch — vitest would fail the run on a
        // genuinely unhandled rejection.
        await new Promise((resolve) => setImmediate(resolve));

        expect(onAfterEmailVerification).toHaveBeenCalled();
        expect(onAfterLogin).toHaveBeenCalled();
        // Both failures are printed once each, not swallowed silently.
        expect(mockLogError).toHaveBeenCalledWith('Error in onAfterEmailVerification hook:', {
          error: expect.objectContaining({ message: 'async hook boom' }),
        });
        expect(mockLogError).toHaveBeenCalledWith('Error in onAfterLogin hook:', {
          error: expect.objectContaining({ message: 'sync hook boom' }),
        });
        expect(mockCaptureError).not.toHaveBeenCalled();
      });

      test('does not fire onAfterEmailVerification when the email was already verified', async () => {
        const email = 'user@example.com';
        const onAfterEmailVerification = vi.fn();
        mockGetAuthConfig.mockReturnValue({
          magicLink: { enabled: true, allowSignup: true },
          onAfterEmailVerification,
        });

        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        const verifiedDoc = createMockUser({ emails: [{ address: email, verified: true }] });
        mockUsersFindOne.mockResolvedValue(verifiedDoc);
        mockUsersFindOneAndUpsert.mockResolvedValue({ doc: verifiedDoc, isNew: false } as never);

        const { context } = createLoginContext({ cookieToken: 'raw-token' });
        await handleLoginWithMagicLink({}, context);

        expect(onAfterEmailVerification).not.toHaveBeenCalled();
        // Already verified → no redundant positional write.
        expect(mockUsersFindOneAndUpdate).not.toHaveBeenCalled();
      });

      test('rejects disabled users, burns the token, and fires onLoginError', async () => {
        const email = 'disabled@example.com';
        const onLoginError = vi.fn();
        mockGetAuthConfig.mockReturnValue({
          magicLink: { enabled: true, allowSignup: true },
          onLoginError,
        });

        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        const disabledDoc = createMockUser({
          emails: [{ address: email, verified: true }],
          status: 'disabled',
        });
        mockUsersFindOne.mockResolvedValue(disabledDoc);
        mockUsersFindOneAndUpsert.mockResolvedValue({ doc: disabledDoc, isNew: false } as never);

        const { context, clearCookie } = createLoginContext({ cookieToken: 'raw-token' });

        await expect(handleLoginWithMagicLink({}, context)).rejects.toThrow(
          'User account is not active'
        );

        expect(mockTokensFindOneAndDelete).toHaveBeenCalledWith({ _id: tokenDoc!._id });
        expect(clearCookie).toHaveBeenCalled();
        expect(mockStartUserSession).not.toHaveBeenCalled();
        expect(onLoginError).toHaveBeenCalledWith(
          expect.objectContaining({ provider: 'magicLink', error: expect.any(Error) })
        );
      });

      describe('onBeforeLogin', () => {
        const email = 'user@example.com';

        const setupExistingLogin = (verified: boolean) => {
          const tokenDoc = createMockToken({ email });
          mockTokensFindOne.mockResolvedValue(tokenDoc);
          mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
          const userDoc = createMockUser({ emails: [{ address: email, verified }] });
          mockUsersFindOne.mockResolvedValue(userDoc);
          mockUsersFindOneAndUpsert.mockResolvedValue({ doc: userDoc, isNew: false } as never);
          return { tokenDoc, userDoc };
        };

        test('runs with the existing user before the session starts', async () => {
          const onBeforeLogin = vi.fn();
          mockGetAuthConfig.mockReturnValue({
            magicLink: { enabled: true, allowSignup: true },
            onBeforeLogin,
          });
          const { userDoc } = setupExistingLogin(true);
          const { context } = createLoginContext({ cookieToken: 'raw-token' });

          await handleLoginWithMagicLink({}, context);

          expect(onBeforeLogin).toHaveBeenCalledWith({
            provider: 'magicLink',
            user: userDoc,
            connectionInfo: context.connectionInfo,
          });
          expect(onBeforeLogin.mock.invocationCallOrder[0]).toBeLessThan(
            mockStartUserSession.mock.invocationCallOrder[0]
          );
        });

        test('a throwing hook restores the token, writes nothing and fires onLoginError', async () => {
          const rejection = new Error('Your account is locked');
          const onBeforeLogin = vi.fn().mockRejectedValue(rejection);
          const onLoginError = vi.fn();
          const onAfterLogin = vi.fn();
          const onAfterEmailVerification = vi.fn();
          mockGetAuthConfig.mockReturnValue({
            magicLink: { enabled: true, allowSignup: true },
            onBeforeLogin,
            onLoginError,
            onAfterLogin,
            onAfterEmailVerification,
          });
          // Unverified, so an approved login would also claim the email: a veto
          // must stop before that write.
          const { tokenDoc } = setupExistingLogin(false);
          const { context } = createLoginContext({ cookieToken: 'raw-token' });

          await expect(handleLoginWithMagicLink({}, context)).rejects.toBe(rejection);

          expect(mockTokensInsertOne).toHaveBeenCalledWith(tokenDoc);
          expect(mockUsersFindOneAndUpdate).not.toHaveBeenCalled();
          expect(mockStartUserSession).not.toHaveBeenCalled();
          expect(onAfterLogin).not.toHaveBeenCalled();
          expect(onAfterEmailVerification).not.toHaveBeenCalled();
          expect(onLoginError).toHaveBeenCalledWith(
            expect.objectContaining({ provider: 'magicLink', error: rejection })
          );
        });

        test('rejects verified-email login when account is disabled during onBeforeLogin', async () => {
          const onAfterLogin = vi.fn();
          const onLoginError = vi.fn();
          const onBeforeLogin = vi.fn().mockImplementation(async () => {
            mockUsersFindOne.mockResolvedValue(null as never);
          });
          mockGetAuthConfig.mockReturnValue({
            magicLink: { enabled: true, allowSignup: true },
            onBeforeLogin,
            onAfterLogin,
            onLoginError,
          });
          setupExistingLogin(true);
          const { context, clearCookie } = createLoginContext({ cookieToken: 'raw-token' });

          await expect(handleLoginWithMagicLink({}, context)).rejects.toThrow(
            'User account is not active'
          );

          expect(onBeforeLogin).toHaveBeenCalledTimes(1);
          expect(clearCookie).toHaveBeenCalled();
          expect(mockStartUserSession).not.toHaveBeenCalled();
          expect(onAfterLogin).not.toHaveBeenCalled();
          expect(onLoginError).toHaveBeenCalledTimes(1);
        });

        test('is not called for a new account', async () => {
          const onBeforeLogin = vi.fn();
          mockGetAuthConfig.mockReturnValue({
            magicLink: { enabled: true, allowSignup: true },
            onBeforeLogin,
          });
          const tokenDoc = createMockToken({ email });
          mockTokensFindOne.mockResolvedValue(tokenDoc);
          mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
          mockUsersFindOne.mockResolvedValue(null);
          mockUsersFindOneAndUpsert.mockResolvedValue({
            doc: createMockUser({ emails: [{ address: email, verified: true }] }),
            isNew: true,
          } as never);
          const { context } = createLoginContext({ cookieToken: 'raw-token' });

          await handleLoginWithMagicLink({}, context);

          expect(onBeforeLogin).not.toHaveBeenCalled();
        });
      });

      test('aborts without logging in when the token was already claimed (double-spend)', async () => {
        const email = 'user@example.com';
        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(null); // lost the race
        mockUsersFindOne.mockResolvedValue(
          createMockUser({ emails: [{ address: email, verified: true }] })
        );

        const { context } = createLoginContext({ cookieToken: 'raw-token' });

        await expect(handleLoginWithMagicLink({}, context)).rejects.toThrow(
          'Invalid or expired code or magic link'
        );

        expect(mockStartUserSession).not.toHaveBeenCalled();
        // The token claim failed, so the find-or-create must never run.
        expect(mockUsersFindOneAndUpsert).not.toHaveBeenCalled();
        expect(mockUsersFindOneAndUpdate).not.toHaveBeenCalled();
      });
    });

    describe('unknown email (signup branch)', () => {
      const email = 'newuser@example.com';

      const makeDuplicateError = () => {
        const dupError = new MongoServerError({ message: 'E11000 duplicate key' });
        dupError.code = 11000;
        dupError.keyPattern = { 'emails.address': 1 };
        return dupError;
      };

      test('creates the account with a verified email and no authMethods entry', async () => {
        const onBeforeSignup = vi.fn();
        const onAfterSignup = vi.fn();
        mockGetAuthConfig.mockReturnValue({
          magicLink: { enabled: true, allowSignup: true },
          onBeforeSignup,
          onAfterSignup,
        });

        const userId = new ObjectId();
        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        // Pre-gate lookup returns null → unknown email → signup side effects run.
        mockUsersFindOne.mockResolvedValue(null);
        mockResolveUniqueHandle.mockResolvedValue('newuser' as never);
        const newUser = createMockUser({
          _id: userId,
          handle: 'newuser',
          emails: [{ address: email, verified: true }],
          authMethods: {},
        });
        mockUsersFindOneAndUpsert.mockResolvedValue({ doc: newUser, isNew: true } as never);

        const session = createSession();
        const { context, clearCookie } = createLoginContext({
          cookieToken: 'raw-token',
          session,
          connectionInfo: { ip: '127.0.0.1' },
        });

        const result = await handleLoginWithMagicLink({}, context);

        expect(onBeforeSignup).toHaveBeenCalledWith(
          expect.objectContaining({ email, emailVerified: true, provider: 'magicLink' })
        );
        // Successful-signup rate limit bucket is consumed.
        expect(mockConsumeRateLimit).toHaveBeenCalledWith({
          bucket: 'signup',
          type: 'ip',
          value: '127.0.0.1',
        });
        // Token claimed BEFORE the upsert so a double-submit cannot create two accounts.
        const claimOrder = mockTokensFindOneAndDelete.mock.invocationCallOrder[0];
        const upsertOrder = mockUsersFindOneAndUpsert.mock.invocationCallOrder[0];
        expect(claimOrder).toBeLessThan(upsertOrder);
        expect(mockTokensFindOneAndDelete).toHaveBeenCalledWith({ _id: tokenDoc!._id });
        // The insert-only document sets a verified email and no authMethods entry.
        expect(mockUsersFindOneAndUpsert).toHaveBeenCalledWith(
          { emails: { $elemMatch: { address: email } } },
          {
            $setOnInsert: expect.objectContaining({
              handle: 'newuser',
              status: 'active',
              emails: [{ address: email, verified: true }],
              createdAt: expect.any(Date),
              authMethods: {},
            }),
          },
          { upsert: true, collation: { locale: 'en', strength: 2 } }
        );
        expect(mockStartUserSession).toHaveBeenCalledWith(session.authToken, userId);
        expect(onAfterSignup).toHaveBeenCalledWith(
          expect.objectContaining({
            provider: 'magicLink',
            user: newUser,
            session: expect.objectContaining({ authToken: FRESH_AUTH_TOKEN }),
          })
        );
        expect(clearCookie).toHaveBeenCalled();
        expect(result).toEqual({
          user: { id: userId, handle: 'newuser' },
          session: { authToken: FRESH_AUTH_TOKEN },
        });
      });

      test('uses the generateHandle hook when configured', async () => {
        const generateHandle = vi.fn().mockResolvedValue('custom-handle');
        mockGetAuthConfig.mockReturnValue({
          magicLink: { enabled: true, allowSignup: true },
          generateHandle,
        });

        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        mockUsersFindOne.mockResolvedValue(null);
        mockResolveUniqueHandle.mockResolvedValue('custom-handle' as never);
        mockUsersFindOneAndUpsert.mockResolvedValue({
          doc: createMockUser({
            handle: 'custom-handle',
            emails: [{ address: email, verified: true }],
          }),
          isNew: true,
        } as never);

        const { context } = createLoginContext({ cookieToken: 'raw-token' });
        await handleLoginWithMagicLink({}, context);

        expect(generateHandle).toHaveBeenCalledWith({ email });
        expect(mockResolveUniqueHandle).toHaveBeenCalledWith('custom-handle', email, {
          throwOnConflict: false,
        });
      });

      test('rejects the signup when allowSignup is not enabled and fires onSignupError', async () => {
        const onBeforeSignup = vi.fn();
        const onLoginError = vi.fn();
        const onSignupError = vi.fn();
        mockGetAuthConfig.mockReturnValue({
          magicLink: { enabled: true },
          onBeforeSignup,
          onLoginError,
          onSignupError,
        });

        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        // Signup disabled → the upsert runs with upsert:false, which returns
        // no doc for an unknown email.
        mockUsersFindOneAndUpsert.mockResolvedValue({ doc: null, isNew: false } as never);

        const { context, clearCookie } = createLoginContext({ cookieToken: 'raw-token' });

        await expect(handleLoginWithMagicLink({}, context)).rejects.toThrow(
          'Sign up with magic link is not enabled'
        );

        // Signup disabled → the pre-gate (onBeforeSignup, signup rate limit,
        // handle resolution) is skipped entirely.
        expect(onBeforeSignup).not.toHaveBeenCalled();
        expect(mockStartUserSession).not.toHaveBeenCalled();
        expect(clearCookie).toHaveBeenCalled();
        // The token IS claimed at the commit point, then restored because no
        // account was created and the link must stay usable.
        expect(mockTokensFindOneAndDelete).toHaveBeenCalledWith({ _id: tokenDoc!._id });
        expect(mockTokensInsertOne).toHaveBeenCalledWith(tokenDoc);
        // A forbidden signup attempt routes to onSignupError (as the old signup
        // path did), never onLoginError.
        expect(onSignupError).toHaveBeenCalledWith(
          expect.objectContaining({ provider: 'magicLink', error: expect.any(Error) })
        );
        expect(onLoginError).not.toHaveBeenCalled();
      });

      test('refuses a handle-less insert when a concurrent hard-delete voids the pre-gate match', async () => {
        // Race: the pre-gate lookup finds an existing account (so no handle is
        // resolved and this is a login, not a signup), but before the atomic
        // find-or-create runs, a concurrent hard-delete clears that account's
        // emails. The $elemMatch now misses. Because no handle was resolved, the
        // insert is refused (upsert:false), so the op returns null instead of
        // inserting a doc with a missing handle.
        const onSignupError = vi.fn();
        const onLoginError = vi.fn();
        mockGetAuthConfig.mockReturnValue({
          magicLink: { enabled: true, allowSignup: true },
          onSignupError,
          onLoginError,
        });

        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        // Pre-gate sees the (about-to-be-deleted) account → skips signup side
        // effects, leaves resolvedHandle undefined.
        mockUsersFindOne.mockResolvedValue(
          createMockUser({ emails: [{ address: email, verified: true }] })
        );
        // Atomic op finds nothing (emails cleared) and, with insert refused,
        // returns no doc.
        mockUsersFindOneAndUpsert.mockResolvedValue({ doc: null, isNew: false } as never);

        const { context, clearCookie } = createLoginContext({ cookieToken: 'raw-token' });

        // Surfaced as a transient "not active" login failure the user can retry,
        // NOT the misleading "sign up is not enabled" (signup IS enabled here).
        await expect(handleLoginWithMagicLink({}, context)).rejects.toThrow(
          'User account is not active'
        );

        // Insert was refused, so upsert is false and no handle-less doc is written.
        expect(mockUsersFindOneAndUpsert).toHaveBeenCalledWith(
          { emails: { $elemMatch: { address: email } } },
          expect.any(Object),
          { upsert: false, collation: { locale: 'en', strength: 2 } }
        );
        expect(mockStartUserSession).not.toHaveBeenCalled();
        expect(clearCookie).toHaveBeenCalled();
        // Nothing was created — restore the token so the link stays usable.
        expect(mockTokensInsertOne).toHaveBeenCalledWith(tokenDoc);
        // A login whose account vanished routes to onLoginError, never onSignupError.
        expect(onLoginError).toHaveBeenCalledWith(
          expect.objectContaining({ provider: 'magicLink', error: expect.any(Error) })
        );
        expect(onSignupError).not.toHaveBeenCalled();
      });

      test('a throwing onBeforeSignup restores the claimed token and fires onSignupError', async () => {
        // onBeforeSignup runs in the pre-gate — after the token claim (claiming
        // first keeps a concurrent double-submit from running the signup side
        // effects twice) but inside the error-hook try/catch. Its rejection
        // aborts before the upsert, the claimed token is restored, and (because
        // the unknown email marked this a signup attempt) the failure routes to
        // onSignupError, preserving the hook's veto contract.
        const onBeforeSignup = vi.fn().mockRejectedValue(new Error('Domain not allowed'));
        const onSignupError = vi.fn();
        const onLoginError = vi.fn();
        mockGetAuthConfig.mockReturnValue({
          magicLink: { enabled: true, allowSignup: true },
          onBeforeSignup,
          onSignupError,
          onLoginError,
        });

        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        mockUsersFindOne.mockResolvedValue(null);

        const { context } = createLoginContext({ cookieToken: 'raw-token' });

        await expect(handleLoginWithMagicLink({}, context)).rejects.toThrow('Domain not allowed');

        expect(mockUsersFindOneAndUpsert).not.toHaveBeenCalled();
        // Token claimed at the commit point, then restored because no account
        // was created — the (real) user can retry after fixing the issue.
        expect(mockTokensFindOneAndDelete).toHaveBeenCalledWith({ _id: tokenDoc!._id });
        expect(mockTokensInsertOne).toHaveBeenCalledWith(tokenDoc);
        expect(mockStartUserSession).not.toHaveBeenCalled();
        expect(onSignupError).toHaveBeenCalledWith(
          expect.objectContaining({ provider: 'magicLink', error: expect.any(Error) })
        );
        expect(onLoginError).not.toHaveBeenCalled();
      });

      test('aborts without creating an account when the token was already claimed', async () => {
        const onBeforeSignup = vi.fn();
        const onSignupError = vi.fn();
        const onLoginError = vi.fn();
        mockGetAuthConfig.mockReturnValue({
          magicLink: { enabled: true, allowSignup: true },
          onBeforeSignup,
          onSignupError,
          onLoginError,
        });
        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(null); // lost the race
        mockUsersFindOne.mockResolvedValue(null);
        mockResolveUniqueHandle.mockResolvedValue('newuser' as never);

        const { context } = createLoginContext({
          cookieToken: 'raw-token',
          connectionInfo: { ip: '127.0.0.1' },
        });

        await expect(handleLoginWithMagicLink({}, context)).rejects.toThrow(
          'Invalid or expired code or magic link'
        );

        expect(mockUsersFindOneAndUpsert).not.toHaveBeenCalled();
        expect(mockStartUserSession).not.toHaveBeenCalled();
        // The claim is the FIRST step, so a request losing the race (e.g. the
        // link and one-time code used together) runs no signup side effects:
        // no onBeforeSignup rerun, no signup rate-limit slot burned, and the
        // failure routes to onLoginError — it never fires onSignupError to
        // contradict the winner's onAfterSignup.
        expect(onBeforeSignup).not.toHaveBeenCalled();
        expect(mockConsumeRateLimit).not.toHaveBeenCalledWith(
          expect.objectContaining({ bucket: 'signup' })
        );
        expect(onSignupError).not.toHaveBeenCalled();
        expect(onLoginError).toHaveBeenCalledWith(
          expect.objectContaining({ provider: 'magicLink', error: expect.any(Error) })
        );
      });

      test('recovers via the LOGIN path (not signup) when a concurrent request created the account first', async () => {
        const onAfterSignup = vi.fn();
        const onAfterLogin = vi.fn();
        mockGetAuthConfig.mockReturnValue({
          magicLink: { enabled: true, allowSignup: true },
          onAfterSignup,
          onAfterLogin,
        });

        const userId = new ObjectId();
        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        mockResolveUniqueHandle.mockResolvedValue('newuser' as never);

        // The account the concurrent winner just created (already verified).
        const winnerUser = createMockUser({
          _id: userId,
          handle: 'newuser',
          emails: [{ address: email, verified: true }],
          authMethods: {},
        });
        mockUsersFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce(winnerUser);
        // The upsert loses the insert race (duplicate email), retries, and finds
        // the winner's doc as a login (isNew:false).
        mockUsersFindOneAndUpsert
          .mockRejectedValueOnce(makeDuplicateError())
          .mockResolvedValueOnce({ doc: winnerUser, isNew: false } as never);

        const session = createSession();
        const { context } = createLoginContext({ cookieToken: 'raw-token', session });

        const result = await handleLoginWithMagicLink({}, context);

        // Logged in, not signed up: session bound, login hook fired, signup hook NOT.
        expect(mockStartUserSession).toHaveBeenCalledWith(session.authToken, userId);
        expect(onAfterLogin).toHaveBeenCalledWith(
          expect.objectContaining({
            provider: 'magicLink',
            user: winnerUser,
            session: expect.objectContaining({ authToken: FRESH_AUTH_TOKEN }),
          })
        );
        expect(onAfterSignup).not.toHaveBeenCalled();
        expect(result).toEqual({
          user: { id: userId, handle: 'newuser' },
          session: { authToken: FRESH_AUTH_TOKEN },
        });
      });

      test('recovery verifies the email and fires onAfterEmailVerification when the winner was an unverified password signup', async () => {
        const onAfterEmailVerification = vi.fn();
        const onAfterLogin = vi.fn();
        mockGetAuthConfig.mockReturnValue({
          magicLink: { enabled: true, allowSignup: true },
          onAfterEmailVerification,
          onAfterLogin,
        });

        const userId = new ObjectId();
        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        mockUsersFindOne.mockResolvedValue(null);
        mockResolveUniqueHandle.mockResolvedValue('newuser' as never);

        // A concurrent PASSWORD signup created the account as UNVERIFIED.
        const winnerUser = createMockUser({
          _id: userId,
          handle: 'newuser',
          emails: [{ address: email, verified: false }],
          authMethods: { password: { hash: 'x' } },
        });
        const verifiedWinner = createMockUser({
          _id: userId,
          handle: 'newuser',
          emails: [{ address: email, verified: true }],
          authMethods: { password: { hash: 'x' } },
        });
        mockUsersFindOneAndUpsert
          .mockRejectedValueOnce(makeDuplicateError())
          .mockResolvedValueOnce({ doc: winnerUser, isNew: false } as never);
        mockUsersFindOneAndUpdate.mockResolvedValue(verifiedWinner);

        const { context } = createLoginContext({ cookieToken: 'raw-token' });

        await handleLoginWithMagicLink({}, context);

        // The magic link proves ownership → the email is marked verified...
        expect(mockUsersFindOneAndUpdate).toHaveBeenCalledWith(
          {
            _id: userId,
            status: { $nin: ['deleted', 'disabled'] },
            emails: { $elemMatch: { address: email, verified: { $ne: true } } },
          },
          { $set: { 'emails.$.verified': true, authMethods: {} } },
          { collation: { locale: 'en', strength: 2 }, returnDocument: 'after' }
        );
        // ...and the verification hook fires (it would not on the signup tail).
        expect(onAfterEmailVerification).toHaveBeenCalledWith(
          expect.objectContaining({ provider: 'magicLink', user: verifiedWinner })
        );
        expect(onAfterLogin).toHaveBeenCalled();
      });

      test('recovery rejects when the winning account is disabled', async () => {
        mockGetAuthConfig.mockReturnValue({ magicLink: { enabled: true, allowSignup: true } });

        const userId = new ObjectId();
        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        mockUsersFindOne.mockResolvedValue(null);
        mockResolveUniqueHandle.mockResolvedValue('newuser' as never);

        const disabledWinner = createMockUser({
          _id: userId,
          handle: 'newuser',
          status: 'disabled',
          emails: [{ address: email, verified: true }],
          authMethods: {},
        });
        mockUsersFindOneAndUpsert
          .mockRejectedValueOnce(makeDuplicateError())
          .mockResolvedValueOnce({ doc: disabledWinner, isNew: false } as never);

        const { context } = createLoginContext({ cookieToken: 'raw-token' });

        await expect(handleLoginWithMagicLink({}, context)).rejects.toThrow(
          'User account is not active'
        );
        expect(mockStartUserSession).not.toHaveBeenCalled();
      });

      test('rethrows a non-duplicate upsert error and restores the claimed token', async () => {
        mockGetAuthConfig.mockReturnValue({ magicLink: { enabled: true, allowSignup: true } });
        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        mockUsersFindOne.mockResolvedValue(null);
        mockResolveUniqueHandle.mockResolvedValue('newuser' as never);
        mockUsersFindOneAndUpsert.mockRejectedValue(new Error('disk full'));

        const { context } = createLoginContext({ cookieToken: 'raw-token' });

        await expect(handleLoginWithMagicLink({}, context)).rejects.toThrow('disk full');
        expect(mockStartUserSession).not.toHaveBeenCalled();
        // No account was created, so the single-use token must not stay
        // burned — the claimed doc is re-inserted and the link works on retry.
        expect(mockTokensInsertOne).toHaveBeenCalledWith(tokenDoc);
      });

      test('treats a handle-keyPattern duplicate as a non-email duplicate and restores the token', async () => {
        mockGetAuthConfig.mockReturnValue({ magicLink: { enabled: true, allowSignup: true } });
        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        mockUsersFindOne.mockResolvedValue(null);
        mockResolveUniqueHandle.mockResolvedValue('newuser' as never);

        // Duplicate key on `handle`, not on the email — isDuplicateEmailError is
        // false, so it is NOT retried as a login; it surfaces and the token is
        // restored.
        const handleCollision = new MongoServerError({ message: 'E11000 duplicate key' });
        handleCollision.code = 11000;
        handleCollision.keyPattern = { handle: 1 };
        mockUsersFindOneAndUpsert.mockRejectedValue(handleCollision);

        const { context } = createLoginContext({ cookieToken: 'raw-token' });

        await expect(handleLoginWithMagicLink({}, context)).rejects.toThrow();
        expect(mockStartUserSession).not.toHaveBeenCalled();
        expect(mockTokensInsertOne).toHaveBeenCalledWith(tokenDoc);
      });

      test('a failing token restore does not mask the original upsert error', async () => {
        mockGetAuthConfig.mockReturnValue({ magicLink: { enabled: true, allowSignup: true } });
        const tokenDoc = createMockToken({ email });
        mockTokensFindOne.mockResolvedValue(tokenDoc);
        mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
        mockUsersFindOne.mockResolvedValue(null);
        mockResolveUniqueHandle.mockResolvedValue('newuser' as never);
        mockUsersFindOneAndUpsert.mockRejectedValue(new Error('disk full'));
        mockTokensInsertOne.mockRejectedValue(new Error('db down'));

        const { context } = createLoginContext({ cookieToken: 'raw-token' });

        await expect(handleLoginWithMagicLink({}, context)).rejects.toThrow('disk full');
        const restoreError = expect.objectContaining({ message: 'db down' });
        expect(mockLogError).toHaveBeenCalledWith(
          'Failed to restore a magic link token after a failed signup:',
          { error: restoreError }
        );
        expect(mockCaptureError).not.toHaveBeenCalled();
      });
    });
  });

  describe('handleLoginWithOneTimeCode', () => {
    const email = 'user@example.com';
    const CODE = '482193';

    const codeContext = (connectionInfo: Context['connectionInfo'] = {}) => {
      const session = createSession();
      return {
        session,
        context: createContext({ session, connectionInfo }),
      };
    };

    beforeEach(() => {
      mockValidateEmail.mockReturnValue(email);
    });

    test('throws ValidationError and skips rate limiting when user is already authenticated', async () => {
      const { context } = codeContext();
      context.user = {
        id: '507f1f77bcf86cd799439099',
        handle: 'existinguser',
        roles: [],
        hasRole: () => false,
        requireRole: () => {},
      };

      let thrown: unknown;
      try {
        await handleLoginWithOneTimeCode({ email, code: CODE }, context);
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).name).toBe('ValidationError');
      expect((thrown as Error).message).toBe('User is already authenticated');
      expect((thrown as { code?: string }).code).toBe('ALREADY_AUTHENTICATED');
      expect(mockConsumeRateLimit).not.toHaveBeenCalled();
      expect(mockTokensFindOne).not.toHaveBeenCalled();
      expect(mockTokensUpdateMany).not.toHaveBeenCalled();
      expect(mockTokensFindOneAndDelete).not.toHaveBeenCalled();
      expect(mockStartUserSession).not.toHaveBeenCalled();
    });

    test('throws when magic link auth is not enabled', async () => {
      mockGetAuthConfig.mockReturnValue({});
      const { context } = codeContext();

      await expect(handleLoginWithOneTimeCode({ email, code: CODE }, context)).rejects.toThrow(
        'Magic link authentication is not enabled'
      );
    });

    test('checks rate limits (ip and email) before looking up the code', async () => {
      const ip = '127.0.0.1';
      const tokenDoc = createMockToken({ email });
      mockTokensFindOne.mockResolvedValue(tokenDoc);
      mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
      const userDoc = createMockUser({ emails: [{ address: email, verified: true }] });
      mockUsersFindOne.mockResolvedValue(userDoc);
      mockUsersFindOneAndUpsert.mockResolvedValue({ doc: userDoc, isNew: false } as never);
      const { context } = codeContext({ ip });

      await handleLoginWithOneTimeCode({ email, code: CODE }, context);

      expect(mockConsumeRateLimit).toHaveBeenCalledWith({
        bucket: 'oneTimeCode',
        type: 'ip',
        value: ip,
      });
      expect(mockConsumeRateLimit).toHaveBeenCalledWith({
        bucket: 'oneTimeCode',
        type: 'email',
        value: email,
      });
    });

    test('logs in an existing user with a valid code and consumes the doc', async () => {
      const userId = new ObjectId();
      const onAfterLogin = vi.fn();
      mockGetAuthConfig.mockReturnValue({
        magicLink: { enabled: true, allowSignup: true },
        onAfterLogin,
      });

      const tokenDoc = createMockToken({ email });
      mockTokensFindOne.mockResolvedValue(tokenDoc);
      mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
      const userDoc = createMockUser({
        _id: userId,
        emails: [{ address: email, verified: true }],
      });
      mockUsersFindOne.mockResolvedValue(userDoc);
      mockUsersFindOneAndUpsert.mockResolvedValue({ doc: userDoc, isNew: false } as never);

      const { context, session } = codeContext();
      const result = await handleLoginWithOneTimeCode({ email, code: CODE }, context);

      // Lookup is keyed by email + hashed code and excludes capped docs.
      expect(mockTokensFindOne).toHaveBeenCalledWith({
        email,
        code: sha256(CODE),
        attempts: { $lt: 5 },
      });
      expect(mockTokensFindOneAndDelete).toHaveBeenCalledWith({ _id: tokenDoc!._id });
      expect(mockStartUserSession).toHaveBeenCalledWith(session.authToken, userId);
      expect(onAfterLogin).toHaveBeenCalledWith(expect.objectContaining({ provider: 'magicLink' }));
      expect(result).toEqual({
        user: { id: userId, handle: 'testuser' },
        session: { authToken: FRESH_AUTH_TOKEN },
      });
    });

    test('normalizes whitespace and dashes in the typed code', async () => {
      const tokenDoc = createMockToken({ email });
      mockTokensFindOne.mockResolvedValue(tokenDoc);
      mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
      const userDoc = createMockUser({ emails: [{ address: email, verified: true }] });
      mockUsersFindOne.mockResolvedValue(userDoc);
      mockUsersFindOneAndUpsert.mockResolvedValue({ doc: userDoc, isNew: false } as never);

      const { context } = codeContext();
      await handleLoginWithOneTimeCode({ email, code: ' 482 - 193 ' }, context);

      expect(mockTokensFindOne).toHaveBeenCalledWith(
        expect.objectContaining({ code: sha256(CODE) })
      );
    });

    test('counts a wrong guess against all outstanding codes and throws generically', async () => {
      mockTokensFindOne.mockResolvedValue(null);

      const { context } = codeContext();
      await expect(handleLoginWithOneTimeCode({ email, code: '000000' }, context)).rejects.toThrow(
        'Invalid or expired code or magic link'
      );

      expect(mockTokensUpdateMany).toHaveBeenCalledWith({ email }, { $inc: { attempts: 1 } });
      expect(mockTokensFindOneAndDelete).not.toHaveBeenCalled();
      expect(mockStartUserSession).not.toHaveBeenCalled();
    });

    test('throws the same generic error for an unknown email (no enumeration)', async () => {
      mockTokensFindOne.mockResolvedValue(null);

      const { context } = codeContext();
      await expect(handleLoginWithOneTimeCode({ email, code: CODE }, context)).rejects.toThrow(
        'Invalid or expired code or magic link'
      );
    });

    test('deletes the doc and throws when the code is expired', async () => {
      const expiredDoc = createMockToken({ email, expiresAt: new Date(Date.now() - 1000) });
      mockTokensFindOne.mockResolvedValue(expiredDoc);
      mockTokensFindOneAndDelete.mockResolvedValue(expiredDoc);

      const { context } = codeContext();
      await expect(handleLoginWithOneTimeCode({ email, code: CODE }, context)).rejects.toThrow(
        'Code or magic link has expired'
      );

      expect(mockTokensFindOneAndDelete).toHaveBeenCalledWith({ _id: expiredDoc!._id });
      expect(mockStartUserSession).not.toHaveBeenCalled();
    });

    test('rejects an unknown email when allowSignup is not enabled', async () => {
      mockGetAuthConfig.mockReturnValue({ magicLink: { enabled: true } });
      const tokenDoc = createMockToken({ email });
      mockTokensFindOne.mockResolvedValue(tokenDoc);
      mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
      // Signup disabled → upsert:false returns no doc for an unknown email.
      mockUsersFindOneAndUpsert.mockResolvedValue({ doc: null, isNew: false } as never);

      const { context } = codeContext();

      await expect(handleLoginWithOneTimeCode({ email, code: CODE }, context)).rejects.toThrow(
        'Sign up with magic link is not enabled'
      );
      expect(mockStartUserSession).not.toHaveBeenCalled();
    });

    test('creates an account when the email is unknown (signup branch)', async () => {
      const userId = new ObjectId();
      const onAfterSignup = vi.fn();
      mockGetAuthConfig.mockReturnValue({
        magicLink: { enabled: true, allowSignup: true },
        onAfterSignup,
      });

      const tokenDoc = createMockToken({ email });
      mockTokensFindOne.mockResolvedValue(tokenDoc);
      mockTokensFindOneAndDelete.mockResolvedValue(tokenDoc);
      // Pre-gate lookup returns null → unknown email → signup.
      mockUsersFindOne.mockResolvedValue(null);
      mockResolveUniqueHandle.mockResolvedValue('user' as never);
      const newUser = createMockUser({
        _id: userId,
        handle: 'user',
        emails: [{ address: email, verified: true }],
        authMethods: {},
      });
      mockUsersFindOneAndUpsert.mockResolvedValue({ doc: newUser, isNew: true } as never);

      const { context } = codeContext();
      const result = await handleLoginWithOneTimeCode({ email, code: CODE }, context);

      expect(mockUsersFindOneAndUpsert).toHaveBeenCalledWith(
        { emails: { $elemMatch: { address: email } } },
        {
          $setOnInsert: expect.objectContaining({
            handle: 'user',
            status: 'active',
            emails: [{ address: email, verified: true }],
            createdAt: expect.any(Date),
            authMethods: {},
          }),
        },
        { upsert: true, collation: { locale: 'en', strength: 2 } }
      );
      expect(onAfterSignup).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'magicLink', user: newUser })
      );
      expect(result).toEqual({
        user: { id: userId, handle: 'user' },
        session: { authToken: FRESH_AUTH_TOKEN },
      });
    });
  });
});
