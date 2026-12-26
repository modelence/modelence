import { ObjectId } from 'mongodb';
import { z } from 'zod';

import { getAuthConfig } from '@/app/authConfig';
import { consumeRateLimit } from '@/server';
import { AuthError, ValidationError } from '../error';
import { Args, Context } from '../methods/types';
import { usersCollection } from './db';
import { backfillOAuthProfile, linkOAuthProvider } from './oauthAccountUpdate';
import {
  consumeOAuthExchangeCode,
  setAuthTokenCookie,
  startUserSession,
  type OAuthPendingLogin,
} from './session';
import type { OAuthProvider, User } from './types';
import { serializeUserForClient, fireAuthHook } from './utils';

/**
 * Same message whether the code is unknown, already redeemed, expired, or bound
 * to an account that is no longer active — the client has no legitimate use for
 * the distinction, and telling them apart would let a caller probe for valid codes.
 */
function invalidCodeError() {
  return new AuthError('Invalid or expired sign-in code', 'INVALID_OAUTH_CODE');
}

/**
 * Applies the writes the callback left to redemption: links the provider found
 * by email, and backfills the profile. Fails like the web callback does when
 * the provider was linked to a different provider account in the meantime.
 */
async function applyPendingLogin(
  user: User,
  provider: OAuthProvider,
  { linkProviderId, ...profile }: OAuthPendingLogin
): Promise<User> {
  if (linkProviderId === undefined) {
    return backfillOAuthProfile(user, profile);
  }

  const linkedUser = await linkOAuthProvider(user, provider, linkProviderId, profile);
  if (!linkedUser) {
    throw new ValidationError(
      'User with this email already exists. Please log in instead.',
      'EMAIL_EXISTS'
    );
  }
  return linkedUser;
}

/**
 * Completes a native OAuth sign-in by exchanging the single-use code the
 * callback deep-linked back to the app for a real session.
 *
 * This is the second half of the mobile flow: the OAuth callback authenticates
 * the user through the ordinary find-or-create path and mints a code, and the
 * app redeems it here over TLS. The session is created at this point rather
 * than in the callback, so a code that is intercepted but never redeemed never
 * corresponds to a live session.
 */
export async function handleLoginWithOAuth(
  args: Args,
  { user, session, connectionInfo, res }: Context
) {
  // Known only after the code is redeemed; until then a failure can't be
  // attributed to a specific provider.
  let provider: OAuthProvider | undefined;

  try {
    if (!session) {
      throw new Error('Session is not initialized');
    }

    // Matches handleLoginWithPassword: an authenticated session must not be
    // silently rebound to another account by a code arriving from anywhere.
    if (user) {
      throw new ValidationError('User is already authenticated', 'ALREADY_AUTHENTICATED');
    }

    const ip = connectionInfo?.ip;
    if (ip) {
      await consumeRateLimit({
        bucket: 'oauthExchange',
        type: 'ip',
        value: ip,
      });
    }

    const code = z.string().min(1).parse(args.code);

    // Optional at the schema level so a code minted by a previous-version
    // instance mid-deploy is still redeemable; whether it is actually required
    // is decided by the challenge stored with the code.
    const codeVerifier = z
      .string()
      .min(1)
      .optional()
      .parse(args.codeVerifier ?? undefined);

    // Commit point: single-use, so concurrent redemptions resolve to one winner.
    // Also where the device binding is enforced — a code minted against another
    // device's challenge does not survive this call.
    const claimed = await consumeOAuthExchangeCode(code, codeVerifier);
    if (!claimed || !ObjectId.isValid(claimed.userId)) {
      throw invalidCodeError();
    }
    provider = claimed.provider;

    // Re-check status here: the account may have been disabled between the
    // callback minting this code and the app redeeming it.
    const userDoc = await usersCollection.findOne({
      _id: new ObjectId(claimed.userId),
      status: { $nin: ['deleted', 'disabled'] },
    });

    if (!userDoc) {
      throw invalidCodeError();
    }

    // The mobile callback skips this hook and leaves it to here, where the
    // session is created, like every other login path. A veto reaches the app
    // as this method's error, and the code is already spent: the user starts
    // a new sign-in. A new account isn't a login: the callback created it after
    // `onBeforeSignup` passed, and web never runs this hook for one either.
    if (!claimed.isSignup) {
      await getAuthConfig().onBeforeLogin?.({
        provider: claimed.provider,
        user: userDoc,
        connectionInfo,
      });

      // Re-check active status after onBeforeLogin so a concurrent
      // disableUser/deleteUser cannot receive a fresh session after invalidation.
      const stillActive = await usersCollection.findOne({
        _id: userDoc._id,
        status: { $nin: ['deleted', 'disabled'] },
      });
      if (!stillActive) {
        throw invalidCodeError();
      }
    }

    // Only now, so a rejected login leaves the account as it was.
    const signedInUser = claimed.pendingLogin
      ? await applyPendingLogin(userDoc, claimed.provider, claimed.pendingLogin)
      : userDoc;

    const userSession = await startUserSession(session.authToken, signedInUser._id);

    // The pre-login token is gone now. A same-tab web redemption may still
    // carry it as a cookie, which takes precedence over the body token, so
    // replace it or the browser would keep presenting the deleted session.
    if (res) {
      setAuthTokenCookie(res, userSession.authToken);
    }

    fireAuthHook('onAfterLogin', () =>
      getAuthConfig().onAfterLogin?.({
        provider: claimed.provider,
        user: signedInUser,
        session: userSession,
        connectionInfo,
      })
    );
    fireAuthHook('login.onSuccess', () => getAuthConfig().login?.onSuccess?.(signedInUser));

    return {
      user: serializeUserForClient(signedInUser),
      session: { authToken: userSession.authToken },
    };
  } catch (error) {
    // Copied to a const so the narrowing holds inside the hook callback.
    const failedProvider = provider;
    if (error instanceof Error && failedProvider) {
      fireAuthHook('onLoginError', () =>
        getAuthConfig().onLoginError?.({
          provider: failedProvider,
          error,
          session,
          connectionInfo,
        })
      );
      fireAuthHook('login.onError', () => getAuthConfig().login?.onError?.(error));
    }
    throw error;
  }
}
