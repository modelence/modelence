import { randomBytes, timingSafeEqual } from 'crypto';
import { type Response } from 'express';
import { ObjectId } from 'mongodb';
import { Module } from '../app/module';
import { isSetupRequired } from '../app/setupStatus';
import { getPublicConfigs } from '../config/server';
import { Store } from '../data/store';
import { schema } from '../data/types';
import { InactiveUserError, RateLimitError } from '../error';
import { consumeRateLimit } from '../rate-limit/rules';
import { time } from '../time';
import { usersCollection } from './db';
import { revalidateUserConnections } from './revocation';
import { hashToken } from './tokenHash';
import { OAuthProvider, Session } from './types';

export const linkNoncesCollection = new Store('_modelenceLinkNonces', {
  schema: {
    nonce: schema.string(),
    // Set on nonces stored as `hashToken(nonce)`. Older docs hold the raw nonce.
    hashed: schema.boolean().optional(),
    userId: schema.string(),
    expiresAt: schema.date(),
  },
  indexes: [
    { key: { nonce: 1 }, unique: true },
    { key: { expiresAt: 1 }, expireAfterSeconds: 0 },
  ],
});

export async function issueLinkNonce(userId: string): Promise<string> {
  const nonce = randomBytes(32).toString('hex');
  await linkNoncesCollection.insertOne({
    nonce: hashToken(nonce),
    hashed: true,
    userId,
    expiresAt: new Date(Date.now() + time.minutes(10)),
  });
  return nonce;
}

export async function consumeLinkNonce(nonce: string): Promise<string | null> {
  const entry =
    (await linkNoncesCollection.findOneAndDelete({ nonce: hashToken(nonce) })) ??
    // Legacy fallback for nonces issued before hashing. Raw nonces and their
    // hashes are both 64 hex chars, so the marker filter is what stops a hash
    // copied from the db from matching its own doc. Remove once no unmarked
    // docs remain (nonces expire 10 minutes after issue).
    (await linkNoncesCollection.findOneAndDelete({ nonce, hashed: { $ne: true } }));
  // MongoDB's TTL cleanup is asynchronous; a nonce must be rejected even if
  // its expired document has not been removed yet.
  if (!entry || !(new Date(entry.expiresAt).getTime() > Date.now())) return null;
  return entry.userId;
}

/**
 * Short-lived, single-use codes that hand an OAuth sign-in back to a native app.
 *
 * The mobile OAuth callback cannot set a usable cookie (no shared cookie jar) and
 * must not put the session token in the deep link: a custom scheme like `myapp://`
 * can be claimed by any installed app, so a token in the URL is handed to whichever
 * app wins the race. Instead the callback mints one of these codes, and the app
 * exchanges it for a real session over TLS via the `loginWithOAuth` mutation.
 *
 * Stored hashed — like magic link tokens and link nonces — because the code
 * travels in a URL and is a bearer credential until redeemed. The TTL is deliberately
 * much shorter than a link nonce's: the app is foregrounded by the deep link and
 * redeems immediately.
 */
export const oauthExchangeCodesCollection = new Store('_modelenceOAuthExchangeCodes', {
  schema: {
    code: schema.string(),
    userId: schema.string(),
    provider: schema.string(),
    /**
     * Hash of the PKCE-style verifier held by the device that started the flow.
     *
     * Always written: `resolveMobileRedirectRequest` rejects an initiation that
     * does not carry a challenge, so every code minted by this version is bound.
     * Kept optional in the schema only to describe rows that may still exist
     * from before the field was introduced — `consumeOAuthExchangeCode` refuses
     * those rather than treating a missing challenge as "no binding required".
     */
    codeChallenge: schema.string().optional(),
    /**
     * Set when the callback created this account. Redemption is then its first
     * sign-in, already gated by `onBeforeSignup`, so `onBeforeLogin` is skipped.
     * Missing on codes minted before the field existed, which count as logins.
     */
    isSignup: schema.boolean().optional(),
    /** Writes the callback left to redemption: see {@link OAuthPendingLogin}. */
    pendingLogin: schema
      .object({
        linkProviderId: schema.string().optional(),
        firstName: schema.string().optional(),
        lastName: schema.string().optional(),
        avatarUrl: schema.string().optional(),
      })
      .optional(),
    expiresAt: schema.date(),
  },
  indexes: [
    { key: { code: 1 }, unique: true },
    { key: { expiresAt: 1 }, expireAfterSeconds: 0 },
  ],
});

const OAUTH_EXCHANGE_CODE_TTL_MINUTES = 1;

/**
 * Writes a native login leaves to redemption, so they happen only once
 * `onBeforeLogin` has passed: a rejected login changes nothing on the account.
 */
export type OAuthPendingLogin = {
  /** Provider account to link to the account found by email (`oauthAccountLinking: 'auto'`). */
  linkProviderId?: string;
  /** Profile from the provider, backfilled into fields the account lacks. */
  firstName?: string;
  lastName?: string;
  avatarUrl?: string;
};

/** What the callback hands over to redemption besides the account. */
export type OAuthExchangeGrant = {
  /** The callback created the account: see `isSignup` on the stored code. */
  isSignup?: boolean;
  pendingLogin?: OAuthPendingLogin;
};

export type ClaimedOAuthExchangeCode = {
  userId: string;
  provider: OAuthProvider;
  isSignup: boolean;
  pendingLogin?: OAuthPendingLogin;
};

export async function issueOAuthExchangeCode(
  userId: string,
  provider: OAuthProvider,
  codeChallenge: string,
  grant: OAuthExchangeGrant = {}
): Promise<string> {
  const code = randomBytes(32).toString('hex');
  await oauthExchangeCodesCollection.insertOne({
    code: hashToken(code),
    userId,
    provider,
    // Stored hashed for the same reason the code is: it is a bearer secret at
    // rest until the flow completes.
    codeChallenge: hashToken(codeChallenge),
    ...(grant.isSignup && { isSignup: true }),
    ...(grant.pendingLogin && { pendingLogin: grant.pendingLogin }),
    expiresAt: new Date(Date.now() + time.minutes(OAUTH_EXCHANGE_CODE_TTL_MINUTES)),
  });
  return code;
}

/**
 * Consumes a single-use OAuth exchange code; returns the bound user and provider,
 * with what the callback handed over to redemption, or null when the code is
 * unknown, already redeemed, expired, or not matched by the verifier of the
 * device that started the flow.
 *
 * The delete is the commit point: concurrent redemptions of the same code resolve
 * to exactly one winner. Expiry is checked explicitly rather than relying on the
 * TTL index, which only sweeps periodically.
 *
 * The verifier check happens after the delete, so a wrong verifier still burns
 * the code rather than leaving it available for another guess.
 */
export async function consumeOAuthExchangeCode(
  code: string,
  codeVerifier?: string | null
): Promise<ClaimedOAuthExchangeCode | null> {
  const entry = await oauthExchangeCodesCollection.findOneAndDelete({ code: hashToken(code) });
  if (!entry) return null;
  if (entry.expiresAt < new Date()) return null;

  // Fail closed. A stored entry with no challenge cannot be verified, so it is
  // rejected rather than accepted unbound: treating "no challenge" as "no check
  // needed" would let anyone who can mint an unbound code bypass the binding
  // entirely, which is the whole point of having one.
  if (!entry.codeChallenge || !codeVerifier) return null;
  if (!timingSafeEqualHex(hashToken(codeVerifier), entry.codeChallenge)) return null;

  return {
    userId: entry.userId,
    provider: entry.provider as OAuthProvider,
    isSignup: entry.isSignup === true,
    ...(entry.pendingLogin && { pendingLogin: entry.pendingLogin }),
  };
}

/** Constant-time comparison of two hex digests of equal expected length. */
function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export const sessionsCollection = new Store('_modelenceSessions', {
  schema: {
    authToken: schema.string(),
    createdAt: schema.date(),
    expiresAt: schema.date(),
    userId: schema.userId().nullable(),
    lastActiveDate: schema.date().optional(),
  },
  indexes: [
    { key: { authToken: 1 }, unique: true },
    { key: { expiresAt: 1 }, expireAfterSeconds: 0 },
    { key: { userId: 1 } },
  ],
});

export type ObtainSessionOptions = {
  /**
   * Whether to save a new anonymous session when the token is missing or
   * unknown. Pass `false` when the caller never returns the new token to the
   * client: a saved session would then be a record nobody can use. The
   * session is saved later if it reaches `_system.session.init`.
   */
  persistNewSession?: boolean;
};

// Anonymous sessions that were handed out without being written to the
// database. Tracked by object identity so the public Session type stays as is.
const unsavedSessions = new WeakSet<Session>();

/** Whether the session has a record in the sessions collection. */
export function isSessionSaved(session: Session): boolean {
  return !unsavedSessions.has(session);
}

export async function obtainSession(
  authToken: string | null,
  { persistNewSession = true }: ObtainSessionOptions = {}
): Promise<Session> {
  if (authToken) {
    const hashedToken = hashToken(authToken);
    let existingSession = await sessionsCollection.findOne({ authToken: hashedToken });
    let isLegacy = false;

    // Legacy fallback: try raw token lookup (pre-hash sessions)
    // Ensure the authToken is not a hex-encoded SHA-256 hash to prevent
    // replay attacks using leaked hashed tokens.
    const isHex64 = /^[0-9a-f]{64}$/i.test(authToken);
    if (!existingSession && !isHex64) {
      existingSession = await sessionsCollection.findOne({ authToken });
      isLegacy = !!existingSession;
    }

    if (existingSession) {
      const expiresAt = new Date(existingSession.expiresAt);
      if (!(expiresAt.getTime() > Date.now())) {
        await sessionsCollection.deleteOne({
          _id: existingSession._id as ObjectId,
          expiresAt: { $lte: new Date() },
        });
        existingSession = null;
      } else {
        if (isLegacy) {
          await sessionsCollection.updateOne(
            { _id: existingSession._id as ObjectId },
            { $set: { authToken: hashedToken } }
          );
        }
        return {
          authToken,
          expiresAt,
          userId: existingSession.userId ?? null,
        };
      }
    }
  }

  return persistNewSession ? await createSession() : createUnsavedSession();
}

function createUnsavedSession(): Session {
  const session: Session = {
    authToken: randomBytes(32).toString('base64url'),
    expiresAt: new Date(Date.now() + time.days(7)),
    userId: null,
  };
  unsavedSessions.add(session);
  return session;
}

/**
 * Writes an unsaved anonymous session to the database under its existing
 * token. The token must stay the same: during SSR the request's call context
 * keeps using this session object while the client hydrates with the token
 * returned by `init`, so both have to refer to the same record.
 *
 * Safe against session fixation because unsaved sessions only ever carry
 * server-generated tokens (an unknown client token is never reused).
 */
async function saveUnsavedSession(session: Session): Promise<Session> {
  await sessionsCollection.insertOne({
    authToken: hashToken(session.authToken),
    createdAt: new Date(),
    expiresAt: session.expiresAt,
    userId: null,
  });
  unsavedSessions.delete(session);
  return session;
}

/**
 * Starts an authenticated session for a sign-in and retires the pre-login one.
 *
 * Every sign-in must use this rather than binding the user to the token the
 * client already holds. That token existed before the user proved who they
 * are, so anyone who planted it in the victim's browser (session fixation)
 * would share the resulting session. A fresh token closes that: the planted
 * copy is deleted and never becomes authenticated.
 *
 * The new session is created before the old one is deleted, so a failed
 * insert leaves the client with its existing (anonymous) session rather than
 * none. Callers must send the returned token back to the client (cookie and
 * response body) — the old one stops working once this returns.
 */
export async function startUserSession(
  previousAuthToken: string | null,
  userId: ObjectId
): Promise<Session> {
  const session = await createSession(userId);

  // Verify active status after inserting so concurrent disableUser/deleteUser
  // (which update status before deleting sessions) either remove this
  // session in cleanup or are observed here.
  const user = await usersCollection.findOne({ _id: userId }, { readPreference: 'primary' });
  if (!user || user.status === 'disabled' || user.status === 'deleted') {
    await sessionsCollection.deleteOne({ authToken: hashToken(session.authToken) });
    throw new InactiveUserError();
  }

  if (previousAuthToken) {
    const previousSession = await sessionsCollection.findOneAndDelete({
      authToken: hashToken(previousAuthToken),
    });
    // Set when the client was already signed in.
    if (previousSession?.userId) {
      await revalidateUserConnections(previousSession.userId);
    }
  }

  return session;
}

export async function setSessionUser(authToken: string, userId: ObjectId) {
  const previousSession = await sessionsCollection.findOneAndUpdate(
    { authToken: hashToken(authToken) },
    {
      $set: { userId },
    },
    { returnDocument: 'before' }
  );
  // Moved from one user to another.
  if (previousSession?.userId && !previousSession.userId.equals(userId)) {
    await revalidateUserConnections(previousSession.userId);
  }
}

export async function clearSessionUser(authToken: string) {
  const previousSession = await sessionsCollection.findOneAndUpdate(
    { authToken: hashToken(authToken) },
    {
      $set: { userId: null },
    },
    { returnDocument: 'before' }
  );
  if (previousSession?.userId) {
    await revalidateUserConnections(previousSession.userId);
  }
}

export async function invalidateAllUserSessions(userId: ObjectId) {
  await sessionsCollection.deleteMany({ userId });
  await revalidateUserConnections(userId);
}

export async function createSession(userId: ObjectId | null = null): Promise<Session> {
  const authToken = randomBytes(32).toString('base64url');
  const now = Date.now();
  const expiresAt = new Date(now + time.days(7));

  await sessionsCollection.insertOne({
    authToken: hashToken(authToken),
    createdAt: new Date(now),
    expiresAt,
    userId,
  });

  return {
    authToken,
    expiresAt,
    userId,
  };
}

async function processSessionHeartbeat(session: Session) {
  const now = Date.now();
  const newExpiresAt = new Date(now + time.days(7));

  await sessionsCollection.updateOne(
    { authToken: hashToken(session.authToken), expiresAt: { $gt: new Date(now) } },
    {
      $set: {
        lastActiveDate: new Date(now),
        expiresAt: newExpiresAt,
      },
    }
  );
}

export function setAuthTokenCookie(res: Response, authToken: string) {
  res.cookie('authToken', authToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: time.days(7),
  });
}

export function clearAuthTokenCookie(res: Response) {
  res.clearCookie('authToken', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
  });
}

export default new Module('_system.session', {
  stores: [sessionsCollection, linkNoncesCollection, oauthExchangeCodesCollection],
  mutations: {
    init: async function (args, { session: contextSession, user, res, connectionInfo }) {
      // Requests with a missing or unknown token carry an unsaved session (see
      // obtainSession). Save the session now unless the IP has exceeded the
      // anonymous session creation limit — when rate-limited, return the
      // unsaved session without persisting a row so pages and SSR still render.
      let session = contextSession;
      if (contextSession && !isSessionSaved(contextSession)) {
        let shouldSave = true;
        if (connectionInfo?.ip) {
          try {
            await consumeRateLimit({ bucket: 'sessionInit', type: 'ip', value: connectionInfo.ip });
          } catch (error) {
            if (error instanceof RateLimitError) {
              shouldSave = false;
            } else {
              throw error;
            }
          }
        }
        if (shouldSave) {
          session = await saveUnsavedSession(contextSession);
        }
      }

      // Only refresh the cookie for logged-in sessions. Writing one for a
      // freshly-minted anonymous session creates a Set-Cookie that the
      // browser then attaches to the client's reconciliation request,
      // shadowing the localStorage token sent in the body — see
      // getCallContext's `cookie || body.authToken` precedence.
      if (res && session?.userId) {
        setAuthTokenCookie(res, session.authToken);
      }

      return {
        session,
        user,
        configs: getPublicConfigs(),
        // Only ever true in development (see isSetupRequired); rides on the
        // init payload so the client learns it without an extra request and
        // without consulting its own build mode.
        ...(isSetupRequired() ? { setupRequired: true } : {}),
      };
    },
    heartbeat: async function (args, { session }) {
      // Session might not exist if there is no database/authentication setup.
      // An unsaved session has no record to extend.
      if (session && isSessionSaved(session)) {
        await processSessionHeartbeat(session);
      }
    },
  },
});
