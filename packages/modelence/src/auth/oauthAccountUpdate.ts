import { usersCollection } from './db';
import type { OAuthProvider, User } from './types';

/** Profile fields an OAuth login fills in when the account has none of its own. */
export type OAuthProfile = Partial<Pick<User, 'firstName' | 'lastName' | 'avatarUrl'>>;

/** The provider's profile fields that the account doesn't have yet. */
export function getProfileBackfill(user: User, profile: OAuthProfile): OAuthProfile {
  return {
    ...(user.firstName === undefined && profile.firstName && { firstName: profile.firstName }),
    ...(user.lastName === undefined && profile.lastName && { lastName: profile.lastName }),
    ...(user.avatarUrl === undefined && profile.avatarUrl && { avatarUrl: profile.avatarUrl }),
  };
}

/**
 * Writes the profile fields the account lacks and returns the account as it is
 * now, without reading it back.
 */
export async function backfillOAuthProfile(user: User, profile: OAuthProfile): Promise<User> {
  const update = getProfileBackfill(user, profile);
  if (Object.keys(update).length === 0) {
    return user;
  }

  await usersCollection.updateOne({ _id: user._id }, { $set: update });
  return { ...user, ...update };
}

/**
 * Links a provider account to an existing account found by email, backfilling
 * the profile in the same atomic update.
 *
 * Returns the account as it is now, or `null` when it was disabled or deleted
 * since it was read, or the provider is linked to a different provider account.
 */
export async function linkOAuthProvider(
  user: User,
  provider: OAuthProvider,
  providerId: string,
  profile: OAuthProfile
): Promise<User | null> {
  const update = getProfileBackfill(user, profile);

  const result = await usersCollection.updateOne(
    {
      _id: user._id,
      status: { $nin: ['deleted', 'disabled'] },
      $or: [
        { [`authMethods.${provider}.id`]: { $exists: false } },
        { [`authMethods.${provider}.id`]: providerId },
      ],
    },
    {
      $set: {
        [`authMethods.${provider}.id`]: providerId,
        ...update,
      },
    }
  );

  if (result.matchedCount === 0) {
    return null;
  }

  return {
    ...user,
    ...update,
    authMethods: {
      ...user.authMethods,
      [provider]: { id: providerId },
    },
  };
}
