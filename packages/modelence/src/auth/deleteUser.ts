import { ObjectId } from 'mongodb';
import { randomUUID } from 'crypto';
import {
  usersCollection,
  emailVerificationTokensCollection,
  resetPasswordTokensCollection,
  magicLinkTokensCollection,
} from './db';
import { invalidateAllUserSessions } from './session';

function getLowercasedUserEmails(userDoc: { emails?: { address: string }[] } | null): string[] {
  return Array.from(
    new Set(
      (userDoc?.emails ?? [])
        .map((e) => e.address?.toLowerCase())
        .filter((address): address is string => Boolean(address))
    )
  );
}

export async function clearTokens(userId: ObjectId, userEmails?: string[]) {
  await emailVerificationTokensCollection.deleteMany({
    userId,
  });

  await resetPasswordTokensCollection.deleteMany({
    userId,
  });

  // Magic link tokens and one-time codes are keyed by email, not userId, so they
  // must be revoked by the user's addresses. Without this, disabling a user leaves
  // any link issued before the disable able to authenticate once re-enabled, and
  // (with allowSignup) a deleted user's old link could create a fresh account for
  // the same email. Magic link tokens are stored under the `validateEmail`-lowercased
  // address while stored addresses may keep original casing (e.g. OAuth accounts),
  // so match lowercased.
  const emailsToClear =
    userEmails ?? getLowercasedUserEmails(await usersCollection.findOne({ _id: userId }));

  if (emailsToClear.length > 0) {
    await magicLinkTokensCollection.deleteMany({ email: { $in: emailsToClear } });
  }
}

export async function disableUser(userId: ObjectId) {
  await usersCollection.updateOne(
    {
      _id: userId,
    },
    {
      $set: {
        status: 'disabled',
        disabledAt: new Date(),
      },
    }
  );

  // Clear tokens and sessions strictly after updating status so no new token or
  // session can be issued in the window before the account becomes disabled.
  await clearTokens(userId);
  await invalidateAllUserSessions(userId);
}

export async function deleteUser(userId: ObjectId) {
  // Read stored emails before wiping `emails` below so magic link / one-time
  // code tokens (keyed by email) can still be revoked after `status` becomes `'deleted'`.
  const userDoc = await usersCollection.findOne({ _id: userId });
  const userEmails = getLowercasedUserEmails(userDoc);

  await usersCollection.updateOne(
    {
      _id: userId,
    },
    {
      $set: {
        handle: `deleted-${userId}-${randomUUID()}`,
        status: 'deleted',
        deletedAt: new Date(),
        authMethods: {},
        emails: [],
      },
    }
  );

  // Clear tokens and sessions strictly after updating status so no new token or
  // session can be issued in the window before the account becomes deleted.
  await clearTokens(userId, userEmails);
  await invalidateAllUserSessions(userId);
}
