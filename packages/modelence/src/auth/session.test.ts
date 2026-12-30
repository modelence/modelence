import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Mock } from 'vitest';
import { ObjectId } from 'mongodb';
import { InactiveUserError, RateLimitError } from '../error';

const mockConsumeRateLimit = vi.fn();

const mockRandomBytes = vi.fn((): { toString: () => string } => ({
  toString: () => 'auth-token',
}));

// Input-sensitive only for the verifier values used by the exchange-code
// binding tests; every other input keeps the single fixed digest the rest of
// this suite is written against.
const VERIFIER_HASHES: Record<string, string> = {
  'right-verifier': 'hashed-right-verifier',
  'wrong-verifier': 'hashed-wrong-verifier',
};
let lastHashInput = '';
const mockDigest = vi.fn(() => VERIFIER_HASHES[lastHashInput] ?? 'hashed-auth-token');
const mockUpdate = vi.fn((value: string) => {
  lastHashInput = value;
  return { digest: mockDigest };
});
const mockCreateHash = vi.fn(() => ({ update: mockUpdate }));
const mockDays = vi.fn(() => 7 * 24 * 60 * 60 * 1000);
const mockMinutes = vi.fn((value: number) => value * 60 * 1000);

vi.doMock('crypto', () => ({
  randomBytes: mockRandomBytes,
  createHash: mockCreateHash,
  timingSafeEqual: (a: Buffer, b: Buffer) => a.equals(b),
}));

vi.doMock('@/time', () => ({
  time: {
    days: mockDays,
    minutes: mockMinutes,
  },
}));

vi.doMock('@/config/server', () => ({
  getPublicConfigs: vi.fn(() => ({})),
}));

vi.doMock('../rate-limit/rules', () => ({
  consumeRateLimit: mockConsumeRateLimit,
}));

const mockRevalidateUserConnections = vi.fn();
vi.doMock('./revocation', () => ({
  revalidateUserConnections: mockRevalidateUserConnections,
}));

const mockUsersFindOne = vi.fn();
vi.doMock('./db', () => ({
  usersCollection: {
    findOne: mockUsersFindOne,
  },
}));

const sessionModule = await import('./session');
const {
  createSession,
  obtainSession,
  setSessionUser,
  startUserSession,
  clearSessionUser,
  invalidateAllUserSessions,
  isSessionSaved,
  sessionsCollection,
  issueOAuthExchangeCode,
  consumeOAuthExchangeCode,
  oauthExchangeCodesCollection,
  issueLinkNonce,
  consumeLinkNonce,
  linkNoncesCollection,
} = sessionModule;
const sessionSystemModule = sessionModule.default;

describe('auth/session', () => {
  const insertOneMock: Mock = vi.fn();
  const findOneMock: Mock = vi.fn();
  const updateOneMock: Mock = vi.fn();
  const deleteOneMock: Mock = vi.fn();
  const findOneAndUpdateMock: Mock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    (
      sessionsCollection as unknown as { findOneAndUpdate: typeof findOneAndUpdateMock }
    ).findOneAndUpdate = findOneAndUpdateMock;
    (sessionsCollection as unknown as { insertOne: typeof insertOneMock }).insertOne =
      insertOneMock;
    (sessionsCollection as unknown as { findOne: typeof findOneMock }).findOne = findOneMock;
    (sessionsCollection as unknown as { updateOne: typeof updateOneMock }).updateOne =
      updateOneMock;
    (sessionsCollection as unknown as { deleteOne: typeof deleteOneMock }).deleteOne =
      deleteOneMock;
  });

  test('createSession inserts session with generated token and returns metadata', async () => {
    const userId = new ObjectId();
    insertOneMock.mockResolvedValue({ acknowledged: true } as never);

    const result = await createSession(userId);

    expect((mockRandomBytes as Mock).mock.calls[0]?.[0]).toBe(32);
    expect(mockCreateHash).toHaveBeenCalledWith('sha256');
    expect(mockUpdate).toHaveBeenCalledWith('auth-token');
    expect(mockDigest).toHaveBeenCalledWith('hex');
    expect(insertOneMock).toHaveBeenCalledWith({
      authToken: 'hashed-auth-token',
      createdAt: expect.any(Date),
      expiresAt: expect.any(Date),
      userId,
    });
    expect(result.authToken).toBe('auth-token');
    expect(result.userId).toBe(userId);
    expect(result.expiresAt).toBeInstanceOf(Date);
  });

  test('obtainSession returns existing session when auth token found', async () => {
    const existing = {
      authToken: 'token',
      expiresAt: new Date(Date.now() + 60_000),
      userId: new ObjectId(),
    };
    findOneMock.mockResolvedValue(existing as never);

    const result = await obtainSession('token');

    // Should look up by hashed token first
    expect(findOneMock).toHaveBeenCalledWith({ authToken: 'hashed-auth-token' });
    // Returns the raw (unhashed) token to the caller
    expect(result).toEqual({
      authToken: 'token',
      expiresAt: existing.expiresAt,
      userId: existing.userId,
    });
  });

  test('obtainSession falls back to raw token lookup for legacy sessions', async () => {
    const legacy = {
      _id: new ObjectId(),
      authToken: 'legacy-raw-token',
      expiresAt: new Date(Date.now() + 60_000),
      userId: new ObjectId(),
    };
    // First call (hashed) returns null; second call (raw) returns legacy
    findOneMock.mockResolvedValueOnce(null as never);
    findOneMock.mockResolvedValueOnce(legacy as never);
    insertOneMock.mockResolvedValue({ acknowledged: true } as never);
    const updateOneMockLocal = vi.fn().mockResolvedValue({ acknowledged: true } as never);
    (sessionsCollection as unknown as { updateOne: typeof updateOneMockLocal }).updateOne =
      updateOneMockLocal;

    const result = await obtainSession('legacy-raw-token');

    expect(findOneMock).toHaveBeenNthCalledWith(1, { authToken: 'hashed-auth-token' });
    expect(findOneMock).toHaveBeenNthCalledWith(2, { authToken: 'legacy-raw-token' });
    // Should migrate the legacy session to hashed
    expect(updateOneMockLocal).toHaveBeenCalledWith(
      { _id: legacy._id },
      { $set: { authToken: 'hashed-auth-token' } }
    );
    expect(result).toEqual({
      authToken: 'legacy-raw-token',
      expiresAt: legacy.expiresAt,
      userId: legacy.userId,
    });
  });

  test('obtainSession rejects expired sessions, deletes them from database, and creates a new session', async () => {
    const expired = {
      _id: new ObjectId(),
      authToken: 'token',
      expiresAt: new Date(Date.now() - 1000),
      userId: new ObjectId(),
    };
    findOneMock.mockResolvedValue(expired as never);
    deleteOneMock.mockResolvedValue({ acknowledged: true } as never);
    insertOneMock.mockResolvedValue({ acknowledged: true } as never);

    const result = await obtainSession('token');

    expect(findOneMock).toHaveBeenCalledWith({ authToken: 'hashed-auth-token' });
    expect(deleteOneMock).toHaveBeenCalledWith({
      _id: expired._id,
      expiresAt: { $lte: expect.any(Date) },
    });
    expect(insertOneMock).toHaveBeenCalled();
    expect(result.authToken).toBe('auth-token');
    expect(result.userId).toBeNull();
  });

  test('obtainSession rejects expired legacy sessions, deletes them, and creates a new session', async () => {
    const expiredLegacy = {
      _id: new ObjectId(),
      authToken: 'legacy-raw-token',
      expiresAt: new Date(Date.now() - 1000),
      userId: new ObjectId(),
    };
    findOneMock.mockResolvedValueOnce(null as never);
    findOneMock.mockResolvedValueOnce(expiredLegacy as never);
    deleteOneMock.mockResolvedValue({ acknowledged: true } as never);
    insertOneMock.mockResolvedValue({ acknowledged: true } as never);

    const result = await obtainSession('legacy-raw-token');

    expect(deleteOneMock).toHaveBeenCalledWith({
      _id: expiredLegacy._id,
      expiresAt: { $lte: expect.any(Date) },
    });
    expect(updateOneMock).not.toHaveBeenCalled();
    expect(insertOneMock).toHaveBeenCalled();
    expect(result.authToken).toBe('auth-token');
    expect(result.userId).toBeNull();
  });

  test('obtainSession returns unsaved session on expired token when persistNewSession is false', async () => {
    const expired = {
      _id: new ObjectId(),
      authToken: 'token',
      expiresAt: new Date(Date.now() - 1000),
      userId: new ObjectId(),
    };
    findOneMock.mockResolvedValue(expired as never);
    deleteOneMock.mockResolvedValue({ acknowledged: true } as never);

    const result = await obtainSession('token', { persistNewSession: false });

    expect(findOneMock).toHaveBeenCalledWith({ authToken: 'hashed-auth-token' });
    expect(deleteOneMock).toHaveBeenCalledWith({
      _id: expired._id,
      expiresAt: { $lte: expect.any(Date) },
    });
    expect(insertOneMock).not.toHaveBeenCalled();
    expect(isSessionSaved(result)).toBe(false);
  });

  test('obtainSession rejects session with invalid or unparseable expiresAt (fail closed)', async () => {
    const invalidSession = {
      _id: new ObjectId(),
      authToken: 'token',
      expiresAt: 'not-a-valid-date',
      userId: new ObjectId(),
    };
    findOneMock.mockResolvedValue(invalidSession as never);
    deleteOneMock.mockResolvedValue({ acknowledged: true } as never);
    insertOneMock.mockResolvedValue({ acknowledged: true } as never);

    const result = await obtainSession('token');

    expect(deleteOneMock).toHaveBeenCalledWith({
      _id: invalidSession._id,
      expiresAt: { $lte: expect.any(Date) },
    });
    expect(insertOneMock).toHaveBeenCalled();
    expect(result.authToken).toBe('auth-token');
    expect(result.userId).toBeNull();
  });

  test('obtainSession creates new session when token missing', async () => {
    findOneMock.mockResolvedValue(null as never);
    insertOneMock.mockResolvedValue({ acknowledged: true } as never);

    const result = await obtainSession(null);

    expect(insertOneMock).toHaveBeenCalled();
    expect(result.authToken).toBe('auth-token');
  });

  test('obtainSession does not fall back to raw token lookup if input is a 64-char hex string (hash replay protection)', async () => {
    const leakedHash = 'a'.repeat(64);

    findOneMock.mockResolvedValue(null as never);
    insertOneMock.mockResolvedValue({ acknowledged: true } as never);

    const result = await obtainSession(leakedHash);

    // Should only look up by hashed token (which is the mock hashed token in tests)
    expect(findOneMock).toHaveBeenCalledTimes(1);
    expect(findOneMock).toHaveBeenCalledWith({ authToken: 'hashed-auth-token' });

    // Should NOT look up by the raw leakedHash string via legacy fallback
    expect(findOneMock).not.toHaveBeenCalledWith({ authToken: leakedHash });

    // Should result in a newly created session instead
    expect(insertOneMock).toHaveBeenCalled();
    expect(result.authToken).toBe('auth-token');
  });

  describe('obtainSession with persistNewSession: false', () => {
    test('returns an unsaved anonymous session when the token is missing', async () => {
      const result = await obtainSession(null, { persistNewSession: false });

      expect(insertOneMock).not.toHaveBeenCalled();
      expect(result.authToken).toBe('auth-token');
      expect(result.userId).toBeNull();
      expect(result.expiresAt).toBeInstanceOf(Date);
      expect(isSessionSaved(result)).toBe(false);
    });

    test('returns an unsaved anonymous session when the token is unknown', async () => {
      findOneMock.mockResolvedValue(null as never);

      const result = await obtainSession('unknown-token', { persistNewSession: false });

      expect(insertOneMock).not.toHaveBeenCalled();
      expect(result.userId).toBeNull();
      expect(isSessionSaved(result)).toBe(false);
    });

    test('still returns the existing session when the token is found', async () => {
      const existing = {
        authToken: 'token',
        expiresAt: new Date(Date.now() + 60_000),
        userId: new ObjectId(),
      };
      findOneMock.mockResolvedValue(existing as never);

      const result = await obtainSession('token', { persistNewSession: false });

      expect(result.userId).toBe(existing.userId);
      expect(isSessionSaved(result)).toBe(true);
    });
  });

  test('sessions created by default are saved', async () => {
    insertOneMock.mockResolvedValue({ acknowledged: true } as never);

    const result = await obtainSession(null);

    expect(isSessionSaved(result)).toBe(true);
  });

  describe('setSessionUser', () => {
    const userId = new ObjectId();

    test('stores user id for session', async () => {
      findOneAndUpdateMock.mockResolvedValue({ userId: null } as never);

      await setSessionUser('token', userId);

      expect(findOneAndUpdateMock).toHaveBeenCalledWith(
        { authToken: 'hashed-auth-token' },
        {
          $set: { userId },
        },
        { returnDocument: 'before' }
      );
    });

    test('cuts the connections of the user the session belonged to before', async () => {
      const previousUserId = new ObjectId();
      findOneAndUpdateMock.mockResolvedValue({ userId: previousUserId } as never);

      await setSessionUser('token', userId);

      expect(mockRevalidateUserConnections).toHaveBeenCalledWith(previousUserId);
    });

    test.each([
      ['anonymous', { userId: null }],
      ["already the user's", { userId: new ObjectId(userId.toString()) }],
      ['unknown', null],
    ])('cuts no connections when the session was %s', async (_case, previousSession) => {
      findOneAndUpdateMock.mockResolvedValue(previousSession as never);

      await setSessionUser('token', userId);

      expect(mockRevalidateUserConnections).not.toHaveBeenCalled();
    });
  });

  describe('startUserSession', () => {
    const findOneAndDeleteMock: Mock = vi.fn();

    beforeEach(() => {
      (
        sessionsCollection as unknown as { findOneAndDelete: typeof findOneAndDeleteMock }
      ).findOneAndDelete = findOneAndDeleteMock;
      insertOneMock.mockResolvedValue({ acknowledged: true } as never);
      findOneAndDeleteMock.mockResolvedValue({ userId: null } as never);
      mockUsersFindOne.mockResolvedValue({ status: 'active' } as never);
    });

    test('issues a fresh token bound to the user instead of reusing the pre-login one', async () => {
      const userId = new ObjectId();

      const result = await startUserSession('pre-login-token', userId);

      expect(insertOneMock).toHaveBeenCalledWith({
        authToken: 'hashed-auth-token',
        createdAt: expect.any(Date),
        expiresAt: expect.any(Date),
        userId,
      });
      expect(result.authToken).toBe('auth-token');
      expect(result.authToken).not.toBe('pre-login-token');
      expect(result.userId).toBe(userId);
      // The pre-login session must never be bound to the user.
      expect(updateOneMock).not.toHaveBeenCalled();
      expect(findOneAndUpdateMock).not.toHaveBeenCalled();
    });

    test('deletes the pre-login session so a planted token goes nowhere', async () => {
      await startUserSession('pre-login-token', new ObjectId());

      expect(mockUpdate).toHaveBeenCalledWith('pre-login-token');
      expect(findOneAndDeleteMock).toHaveBeenCalledWith({ authToken: 'hashed-auth-token' });
    });

    test('creates the new session before deleting the old one', async () => {
      await startUserSession('pre-login-token', new ObjectId());

      expect(insertOneMock.mock.invocationCallOrder[0]).toBeLessThan(
        findOneAndDeleteMock.mock.invocationCallOrder[0]
      );
    });

    test('skips the delete when there was no previous session', async () => {
      await startUserSession(null, new ObjectId());

      expect(insertOneMock).toHaveBeenCalled();
      expect(findOneAndDeleteMock).not.toHaveBeenCalled();
    });

    test('cuts the connections of a previous session that was signed in', async () => {
      const previousUserId = new ObjectId();
      findOneAndDeleteMock.mockResolvedValue({ userId: previousUserId } as never);

      await startUserSession('signed-in-token', new ObjectId());

      expect(mockRevalidateUserConnections).toHaveBeenCalledWith(previousUserId);
    });

    test.each([{ userId: null }, null])(
      'cuts no connections when the previous session was %o',
      async (previousSession) => {
        findOneAndDeleteMock.mockResolvedValue(previousSession as never);

        await startUserSession('pre-login-token', new ObjectId());

        expect(mockRevalidateUserConnections).not.toHaveBeenCalled();
      }
    );

    test('deletes the new session and keeps the previous session when disabled after session insert', async () => {
      const userId = new ObjectId();
      mockUsersFindOne.mockResolvedValue({ _id: userId, status: 'active' } as never);
      insertOneMock.mockImplementationOnce(async () => {
        // Simulate concurrent disableUser running right after session insertion.
        mockUsersFindOne.mockResolvedValueOnce({ _id: userId, status: 'disabled' } as never);
        return { acknowledged: true } as never;
      });

      await expect(startUserSession('pre-login-token', userId)).rejects.toBeInstanceOf(
        InactiveUserError
      );

      expect(insertOneMock).toHaveBeenCalledTimes(1);
      expect(mockUsersFindOne).toHaveBeenCalledWith({ _id: userId }, { readPreference: 'primary' });
      expect(insertOneMock.mock.invocationCallOrder[0]).toBeLessThan(
        mockUsersFindOne.mock.invocationCallOrder[0]
      );
      expect(deleteOneMock).toHaveBeenCalledWith({ authToken: 'hashed-auth-token' });
      expect(findOneAndDeleteMock).not.toHaveBeenCalled();
      expect(mockRevalidateUserConnections).not.toHaveBeenCalled();
    });

    test.each([
      ['deleted', { _id: new ObjectId(), status: 'deleted' }],
      ['missing', null],
    ] as const)(
      'deletes the new session and keeps the previous session when user is %s',
      async (_label, userDoc) => {
        const userId = userDoc?._id ?? new ObjectId();
        mockUsersFindOne.mockResolvedValueOnce(userDoc as never);

        await expect(startUserSession('pre-login-token', userId)).rejects.toBeInstanceOf(
          InactiveUserError
        );

        expect(mockUsersFindOne).toHaveBeenCalledWith(
          { _id: userId },
          { readPreference: 'primary' }
        );
        expect(deleteOneMock).toHaveBeenCalledWith({ authToken: 'hashed-auth-token' });
        expect(findOneAndDeleteMock).not.toHaveBeenCalled();
        expect(mockRevalidateUserConnections).not.toHaveBeenCalled();
      }
    );
  });

  test('clearSessionUser removes user reference from session', async () => {
    const userId = new ObjectId();
    findOneAndUpdateMock.mockResolvedValue({ userId } as never);

    await clearSessionUser('token');

    expect(findOneAndUpdateMock).toHaveBeenCalledWith(
      { authToken: 'hashed-auth-token' },
      {
        $set: { userId: null },
      },
      { returnDocument: 'before' }
    );
    expect(mockRevalidateUserConnections).toHaveBeenCalledWith(userId);
  });

  test.each([{ userId: null }, null])(
    'clearSessionUser cuts no connections when the session was %o',
    async (previousSession) => {
      findOneAndUpdateMock.mockResolvedValue(previousSession as never);

      await clearSessionUser('token');

      expect(mockRevalidateUserConnections).not.toHaveBeenCalled();
    }
  );

  test("invalidateAllUserSessions cuts the user's connections after deleting the sessions", async () => {
    const userId = new ObjectId();
    const deleteManyMock: Mock = vi.fn().mockResolvedValue({ acknowledged: true } as never);
    (sessionsCollection as unknown as { deleteMany: typeof deleteManyMock }).deleteMany =
      deleteManyMock;

    await invalidateAllUserSessions(userId);

    expect(deleteManyMock).toHaveBeenCalledWith({ userId });
    expect(mockRevalidateUserConnections).toHaveBeenCalledWith(userId);
    // Checked before the delete, the sessions would still look valid.
    expect(deleteManyMock.mock.invocationCallOrder[0]).toBeLessThan(
      mockRevalidateUserConnections.mock.invocationCallOrder[0]
    );
  });

  describe('_system.session.init cookie refresh', () => {
    function makeRes() {
      return {
        cookie: vi.fn(),
        clearCookie: vi.fn(),
      } as unknown as import('express').Response;
    }

    test('refreshes the cookie for a logged-in session', async () => {
      const res = makeRes();
      const session = { authToken: 'real-token', expiresAt: new Date(), userId: new ObjectId() };

      await sessionSystemModule.mutations.init.call(
        sessionSystemModule,
        {},
        {
          session,
          user: { id: 'u', email: 'a@b' },
          roles: [],
          clientInfo: {} as never,
          connectionInfo: {} as never,
          res,
        }
      );

      expect(res.cookie as Mock).toHaveBeenCalledWith(
        'authToken',
        'real-token',
        expect.objectContaining({ httpOnly: true })
      );
    });

    test('does NOT write a cookie for an anonymous session', async () => {
      // Regression: an anonymous Set-Cookie would shadow the localStorage
      // token sent in the body of the reconciliation request, causing the
      // server to authenticate as anonymous and the client to overwrite
      // its real token — permanently logging the user out.
      const res = makeRes();
      const session = { authToken: 'fresh-anon-token', expiresAt: new Date(), userId: null };

      await sessionSystemModule.mutations.init.call(
        sessionSystemModule,
        {},
        {
          session,
          user: null,
          roles: [],
          clientInfo: {} as never,
          connectionInfo: {} as never,
          res,
        }
      );

      expect(res.cookie as Mock).not.toHaveBeenCalled();
      expect(res.clearCookie as Mock).not.toHaveBeenCalled();
    });

    test('saves an unsaved session before returning its token to the client', async () => {
      insertOneMock.mockResolvedValue({ acknowledged: true } as never);
      const unsaved = await obtainSession(null, { persistNewSession: false });

      const result = (await sessionSystemModule.mutations.init.call(
        sessionSystemModule,
        {},
        {
          session: unsaved,
          user: null,
          roles: [],
          clientInfo: {} as never,
          connectionInfo: {} as never,
          res: makeRes(),
        }
      )) as { session: { authToken: string } };

      expect(insertOneMock).toHaveBeenCalledTimes(1);
      expect(insertOneMock).toHaveBeenCalledWith(
        expect.objectContaining({ authToken: 'hashed-auth-token', userId: null })
      );
      expect(isSessionSaved(result.session as never)).toBe(true);
    });

    test('saves the unsaved session under its own token so SSR and the client share it', async () => {
      insertOneMock.mockResolvedValue({ acknowledged: true } as never);
      // Distinct tokens per call, so minting a second session would be visible.
      let tokenCounter = 0;
      mockRandomBytes.mockImplementation(() => ({ toString: () => `token-${++tokenCounter}` }));
      try {
        const unsaved = await obtainSession(null, { persistNewSession: false });

        const result = (await sessionSystemModule.mutations.init.call(
          sessionSystemModule,
          {},
          {
            session: unsaved,
            user: null,
            roles: [],
            clientInfo: {} as never,
            connectionInfo: {} as never,
            res: makeRes(),
          }
        )) as { session: { authToken: string; expiresAt: Date } };

        expect(result.session.authToken).toBe(unsaved.authToken);
        expect(insertOneMock).toHaveBeenCalledWith(
          expect.objectContaining({ expiresAt: unsaved.expiresAt })
        );
        // The caller's context session (used by in-process SSR queries) is now saved too.
        expect(isSessionSaved(unsaved)).toBe(true);
      } finally {
        mockRandomBytes.mockImplementation(() => ({ toString: () => 'auth-token' }));
      }
    });

    test('does not insert anything for a session that is already saved', async () => {
      const session = { authToken: 'token', expiresAt: new Date(), userId: null };

      const result = (await sessionSystemModule.mutations.init.call(
        sessionSystemModule,
        {},
        {
          session,
          user: null,
          roles: [],
          clientInfo: {} as never,
          connectionInfo: {} as never,
          res: makeRes(),
        }
      )) as { session: unknown };

      expect(insertOneMock).not.toHaveBeenCalled();
      expect(result.session).toBe(session);
    });

    test('does not throw when res is null (in-process invocations)', async () => {
      const session = {
        authToken: 'token',
        expiresAt: new Date(Date.now() + 60_000),
        userId: new ObjectId(),
      };

      await sessionSystemModule.mutations.init.call(
        sessionSystemModule,
        {},
        {
          session,
          user: { id: 'u', email: 'a@b' },
          roles: [],
          clientInfo: {} as never,
          connectionInfo: {} as never,
          res: null,
        }
      );
    });
  });

  describe('_system.session.init rate limiting', () => {
    test('consumes sessionInit rate limit and saves when session is unsaved and IP is present', async () => {
      insertOneMock.mockResolvedValue({ acknowledged: true } as never);
      const session = await obtainSession(null, { persistNewSession: false });

      const result = (await sessionSystemModule.mutations.init.call(
        sessionSystemModule,
        {},
        {
          session,
          user: null,
          roles: [],
          clientInfo: {} as never,
          connectionInfo: { ip: '203.0.113.1' } as never,
          res: null,
        }
      )) as { session: typeof session };

      expect(mockConsumeRateLimit).toHaveBeenCalledTimes(1);
      expect(mockConsumeRateLimit).toHaveBeenCalledWith({
        bucket: 'sessionInit',
        type: 'ip',
        value: '203.0.113.1',
      });
      expect(insertOneMock).toHaveBeenCalledTimes(1);
      expect(isSessionSaved(result.session)).toBe(true);
    });

    test('skips sessionInit rate limit when anonymous session is already saved', async () => {
      const savedAnonSession = { authToken: 'anon-token', expiresAt: new Date(), userId: null };

      await sessionSystemModule.mutations.init.call(
        sessionSystemModule,
        {},
        {
          session: savedAnonSession,
          user: null,
          roles: [],
          clientInfo: {} as never,
          connectionInfo: { ip: '203.0.113.1' } as never,
          res: null,
        }
      );

      expect(mockConsumeRateLimit).not.toHaveBeenCalled();
      expect(insertOneMock).not.toHaveBeenCalled();
    });

    test('skips sessionInit rate limit when session is null (no-database / setup mode)', async () => {
      await sessionSystemModule.mutations.init.call(
        sessionSystemModule,
        {},
        {
          session: null,
          user: null,
          roles: [],
          clientInfo: {} as never,
          connectionInfo: { ip: '203.0.113.2' } as never,
          res: null,
        }
      );

      expect(mockConsumeRateLimit).not.toHaveBeenCalled();
    });

    test('skips sessionInit rate limit for authenticated sessions', async () => {
      const session = { authToken: 'auth-token', expiresAt: new Date(), userId: new ObjectId() };

      await sessionSystemModule.mutations.init.call(
        sessionSystemModule,
        {},
        {
          session,
          user: { id: 'user-1', email: 'test@example.com' },
          roles: [],
          clientInfo: {} as never,
          connectionInfo: { ip: '203.0.113.1' } as never,
          res: null,
        }
      );

      expect(mockConsumeRateLimit).not.toHaveBeenCalled();
    });

    test('skips sessionInit rate limit when connectionInfo or IP is missing and still saves unsaved session', async () => {
      insertOneMock.mockResolvedValue({ acknowledged: true } as never);
      const session = await obtainSession(null, { persistNewSession: false });

      const result = (await sessionSystemModule.mutations.init.call(
        sessionSystemModule,
        {},
        {
          session,
          user: null,
          roles: [],
          clientInfo: {} as never,
          connectionInfo: {} as never,
          res: null,
        }
      )) as { session: typeof session };

      expect(mockConsumeRateLimit).not.toHaveBeenCalled();
      expect(insertOneMock).toHaveBeenCalledTimes(1);
      expect(isSessionSaved(result.session)).toBe(true);
    });

    test('skips saving unsaved session without throwing when sessionInit rate limit is exceeded', async () => {
      mockConsumeRateLimit.mockRejectedValueOnce(
        new RateLimitError('Too many session initialization requests.')
      );
      const session = await obtainSession(null, { persistNewSession: false });

      const result = (await sessionSystemModule.mutations.init.call(
        sessionSystemModule,
        {},
        {
          session,
          user: null,
          roles: [],
          clientInfo: {} as never,
          connectionInfo: { ip: '203.0.113.99' } as never,
          res: null,
        }
      )) as { session: typeof session; user: unknown; configs: unknown };

      expect(insertOneMock).not.toHaveBeenCalled();
      expect(isSessionSaved(result.session)).toBe(false);
      expect(result.session).toBe(session);
      expect(result.user).toBeNull();
      expect(result.configs).toEqual({});
    });

    test('rethrows unexpected non-RateLimitError failures from consumeRateLimit', async () => {
      mockConsumeRateLimit.mockRejectedValueOnce(new Error('rate limit store unavailable'));
      const session = await obtainSession(null, { persistNewSession: false });

      await expect(
        sessionSystemModule.mutations.init.call(
          sessionSystemModule,
          {},
          {
            session,
            user: null,
            roles: [],
            clientInfo: {} as never,
            connectionInfo: { ip: '203.0.113.99' } as never,
            res: null,
          }
        )
      ).rejects.toThrow('rate limit store unavailable');

      expect(insertOneMock).not.toHaveBeenCalled();
    });
  });

  describe('_system.session.heartbeat', () => {
    test('updates lastActiveDate and expiresAt on active session', async () => {
      updateOneMock.mockResolvedValue({ acknowledged: true } as never);
      const session = {
        authToken: 'token',
        expiresAt: new Date(Date.now() + 60_000),
        userId: new ObjectId(),
      };

      await sessionSystemModule.mutations.heartbeat.call(
        sessionSystemModule,
        {},
        {
          session,
          user: { id: 'u', email: 'a@b' },
          roles: [],
          clientInfo: {} as never,
          connectionInfo: {} as never,
        }
      );

      expect(updateOneMock).toHaveBeenCalledWith(
        { authToken: 'hashed-auth-token', expiresAt: { $gt: expect.any(Date) } },
        {
          $set: {
            lastActiveDate: expect.any(Date),
            expiresAt: expect.any(Date),
          },
        }
      );
    });

    test('does not touch the database for an unsaved session', async () => {
      const unsaved = await obtainSession(null, { persistNewSession: false });

      await sessionSystemModule.mutations.heartbeat.call(
        sessionSystemModule,
        {},
        {
          session: unsaved,
          user: null,
          roles: [],
          clientInfo: {} as never,
          connectionInfo: {} as never,
        }
      );

      expect(updateOneMock).not.toHaveBeenCalled();
    });

    test('does nothing when session is null', async () => {
      await sessionSystemModule.mutations.heartbeat.call(
        sessionSystemModule,
        {},
        {
          session: null,
          user: null,
          roles: [],
          clientInfo: {} as never,
          connectionInfo: {} as never,
        }
      );

      expect(updateOneMock).not.toHaveBeenCalled();
    });
  });

  describe('OAuth exchange codes', () => {
    const insertMock: Mock = vi.fn();
    const findOneAndDeleteMock: Mock = vi.fn();

    beforeEach(() => {
      (oauthExchangeCodesCollection as unknown as { insertOne: typeof insertMock }).insertOne =
        insertMock;
      (
        oauthExchangeCodesCollection as unknown as {
          findOneAndDelete: typeof findOneAndDeleteMock;
        }
      ).findOneAndDelete = findOneAndDeleteMock;
    });

    test('issue stores the code hashed, never in the clear', async () => {
      const code = await issueOAuthExchangeCode('user-id', 'google', 'right-verifier');

      expect(code).toBe('auth-token');
      expect(insertMock).toHaveBeenCalledWith({
        code: 'hashed-auth-token',
        userId: 'user-id',
        provider: 'google',
        codeChallenge: 'hashed-right-verifier',
        expiresAt: expect.any(Date),
      });
      // The returned value is the credential; the stored value must differ.
      expect(insertMock.mock.calls[0][0].code).not.toBe(code);
    });

    test('issue binds the device challenge, stored hashed', async () => {
      await issueOAuthExchangeCode('user-id', 'google', 'right-verifier');

      expect(insertMock).toHaveBeenCalledWith(
        expect.objectContaining({ codeChallenge: 'hashed-right-verifier' })
      );
      // The challenge is a bearer secret until redemption, so it must not be
      // readable from the database.
      expect(insertMock.mock.calls[0][0].codeChallenge).not.toBe('right-verifier');
    });

    // Fail closed: an entry with no challenge cannot be verified, so it must be
    // refused rather than accepted unbound. Treating "no challenge" as "no check
    // needed" would let anyone able to mint an unbound code bypass the binding.
    test('consume refuses a stored entry that carries no challenge', async () => {
      findOneAndDeleteMock.mockResolvedValue({
        userId: 'user-id',
        provider: 'google',
        expiresAt: new Date(Date.now() + 60_000),
      } as never);

      expect(await consumeOAuthExchangeCode('auth-token', 'right-verifier')).toBeNull();
      expect(await consumeOAuthExchangeCode('auth-token')).toBeNull();
    });

    // The attack this closes: a code minted by an attacker's flow, delivered to
    // the victim's device via a crafted myapp://auth?code=... deep link.
    test('consume rejects a code whose challenge the verifier does not match', async () => {
      findOneAndDeleteMock.mockResolvedValue({
        userId: 'user-id',
        provider: 'google',
        codeChallenge: 'hashed-right-verifier',
        expiresAt: new Date(Date.now() + 60_000),
      } as never);

      expect(await consumeOAuthExchangeCode('auth-token', 'wrong-verifier')).toBeNull();
    });

    test('consume accepts a code whose challenge the verifier matches', async () => {
      findOneAndDeleteMock.mockResolvedValue({
        userId: 'user-id',
        provider: 'google',
        codeChallenge: 'hashed-right-verifier',
        expiresAt: new Date(Date.now() + 60_000),
      } as never);

      expect(await consumeOAuthExchangeCode('auth-token', 'right-verifier')).toEqual({
        userId: 'user-id',
        provider: 'google',
        isSignup: false,
      });
    });

    test('issue stores a signup flag and the deferred login writes', async () => {
      await issueOAuthExchangeCode('user-id', 'google', 'right-verifier', {
        isSignup: true,
        pendingLogin: { linkProviderId: 'google-id', firstName: 'Ada' },
      });

      expect(insertMock).toHaveBeenCalledWith(
        expect.objectContaining({
          isSignup: true,
          pendingLogin: { linkProviderId: 'google-id', firstName: 'Ada' },
        })
      );
    });

    test('issue leaves both out of a plain login', async () => {
      await issueOAuthExchangeCode('user-id', 'google', 'right-verifier');

      const stored = insertMock.mock.calls[0][0];
      expect(stored).not.toHaveProperty('isSignup');
      expect(stored).not.toHaveProperty('pendingLogin');
    });

    test('consume returns the signup flag and the deferred login writes', async () => {
      findOneAndDeleteMock.mockResolvedValue({
        userId: 'user-id',
        provider: 'google',
        codeChallenge: 'hashed-right-verifier',
        isSignup: true,
        pendingLogin: { linkProviderId: 'google-id' },
        expiresAt: new Date(Date.now() + 60_000),
      } as never);

      expect(await consumeOAuthExchangeCode('auth-token', 'right-verifier')).toEqual({
        userId: 'user-id',
        provider: 'google',
        isSignup: true,
        pendingLogin: { linkProviderId: 'google-id' },
      });
    });

    test('consume rejects a bound code when no verifier is supplied', async () => {
      findOneAndDeleteMock.mockResolvedValue({
        userId: 'user-id',
        provider: 'google',
        codeChallenge: 'hashed-right-verifier',
        expiresAt: new Date(Date.now() + 60_000),
      } as never);

      expect(await consumeOAuthExchangeCode('auth-token')).toBeNull();
    });

    // A wrong verifier still burns the code, so it cannot be guessed at twice.
    test('consume burns the code even when the verifier is wrong', async () => {
      findOneAndDeleteMock.mockResolvedValue({
        userId: 'user-id',
        provider: 'google',
        codeChallenge: 'hashed-right-verifier',
        expiresAt: new Date(Date.now() + 60_000),
      } as never);

      await consumeOAuthExchangeCode('auth-token', 'wrong-verifier');

      expect(findOneAndDeleteMock).toHaveBeenCalledTimes(1);
    });

    test('issue uses a one-minute TTL', async () => {
      await issueOAuthExchangeCode('user-id', 'google', 'right-verifier');

      expect(mockMinutes).toHaveBeenCalledWith(1);
    });

    test('consume looks up by hash and returns the binding', async () => {
      findOneAndDeleteMock.mockResolvedValue({
        userId: 'user-id',
        provider: 'github',
        codeChallenge: 'hashed-right-verifier',
        expiresAt: new Date(Date.now() + 60_000),
      } as never);

      const result = await consumeOAuthExchangeCode('auth-token', 'right-verifier');

      expect(findOneAndDeleteMock).toHaveBeenCalledWith({ code: 'hashed-auth-token' });
      // A code with no signup flag, as minted before the flag existed, is a login.
      expect(result).toEqual({ userId: 'user-id', provider: 'github', isSignup: false });
    });

    test('consume returns null for an unknown or already-redeemed code', async () => {
      findOneAndDeleteMock.mockResolvedValue(null as never);

      expect(await consumeOAuthExchangeCode('auth-token')).toBeNull();
    });

    // The TTL index only sweeps periodically, so expiry is enforced on read too.
    test('consume rejects an expired code the TTL index has not swept yet', async () => {
      findOneAndDeleteMock.mockResolvedValue({
        userId: 'user-id',
        provider: 'google',
        expiresAt: new Date(Date.now() - 1000),
      } as never);

      expect(await consumeOAuthExchangeCode('auth-token')).toBeNull();
    });

    test('consume deletes the code, making it single-use', async () => {
      findOneAndDeleteMock.mockResolvedValue({
        userId: 'user-id',
        provider: 'google',
        expiresAt: new Date(Date.now() + 60_000),
      } as never);

      await consumeOAuthExchangeCode('auth-token');

      // findOneAndDelete is the atomic commit point: a concurrent second
      // redemption finds nothing.
      expect(findOneAndDeleteMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('link nonces', () => {
    const insertMock: Mock = vi.fn();
    const findOneAndDeleteMock: Mock = vi.fn();

    beforeEach(() => {
      findOneAndDeleteMock.mockReset();
      (linkNoncesCollection as unknown as { insertOne: typeof insertMock }).insertOne = insertMock;
      (
        linkNoncesCollection as unknown as { findOneAndDelete: typeof findOneAndDeleteMock }
      ).findOneAndDelete = findOneAndDeleteMock;
    });

    test('issue stores the nonce hashed and marked, returning the raw value', async () => {
      const nonce = await issueLinkNonce('user-id');

      expect(nonce).toBe('auth-token');
      expect(insertMock).toHaveBeenCalledWith({
        nonce: 'hashed-auth-token',
        hashed: true,
        userId: 'user-id',
        expiresAt: expect.any(Date),
      });
    });

    test('consume looks the nonce up by its hash', async () => {
      findOneAndDeleteMock.mockResolvedValueOnce({
        userId: 'user-id',
        expiresAt: new Date(Date.now() + 60_000),
      });

      await expect(consumeLinkNonce('auth-token')).resolves.toBe('user-id');

      expect(findOneAndDeleteMock).toHaveBeenCalledTimes(1);
      expect(findOneAndDeleteMock).toHaveBeenCalledWith({ nonce: 'hashed-auth-token' });
    });

    test('consume still accepts a nonce issued before hashing, from unmarked docs only', async () => {
      findOneAndDeleteMock.mockResolvedValueOnce(null).mockResolvedValueOnce({
        userId: 'user-id',
        expiresAt: new Date(Date.now() + 60_000),
      });

      await expect(consumeLinkNonce('auth-token')).resolves.toBe('user-id');

      // The marker filter keeps a hash copied from the db from matching its own doc.
      expect(findOneAndDeleteMock).toHaveBeenLastCalledWith({
        nonce: 'auth-token',
        hashed: { $ne: true },
      });
    });

    test('consume returns null for an unknown nonce', async () => {
      findOneAndDeleteMock.mockResolvedValue(null);

      await expect(consumeLinkNonce('auth-token')).resolves.toBeNull();
    });

    test('consume rejects an expired nonce that MongoDB has not swept yet', async () => {
      findOneAndDeleteMock.mockResolvedValueOnce({
        userId: 'user-id',
        expiresAt: new Date(Date.now() - 1),
      });

      await expect(consumeLinkNonce('auth-token')).resolves.toBeNull();
    });
  });
});
