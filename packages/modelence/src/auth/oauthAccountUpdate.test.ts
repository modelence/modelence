import { ObjectId } from 'mongodb';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const mockUpdateOne = vi.fn();

vi.doMock('./db', () => ({
  usersCollection: { updateOne: mockUpdateOne },
}));

const { getProfileBackfill, backfillOAuthProfile, linkOAuthProvider } = await import(
  './oauthAccountUpdate'
);

const USER_ID = new ObjectId();

function makeUser(overrides: Record<string, unknown> = {}) {
  return {
    _id: USER_ID,
    handle: 'user',
    status: 'active',
    emails: [],
    createdAt: new Date(),
    authMethods: { password: { hash: 'h' } },
    ...overrides,
  } as never;
}

describe('auth/oauthAccountUpdate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdateOne.mockResolvedValue({ matchedCount: 1 });
  });

  describe('getProfileBackfill', () => {
    test('takes only the fields the account lacks', () => {
      expect(
        getProfileBackfill(makeUser({ firstName: 'Own' }), {
          firstName: 'Ada',
          lastName: 'Lovelace',
        })
      ).toEqual({ lastName: 'Lovelace' });
    });

    test('ignores empty provider values', () => {
      expect(getProfileBackfill(makeUser(), { firstName: '', avatarUrl: undefined })).toEqual({});
    });
  });

  describe('backfillOAuthProfile', () => {
    test('writes nothing when there is nothing to fill', async () => {
      const user = makeUser({ firstName: 'Own' });

      expect(await backfillOAuthProfile(user, { firstName: 'Ada' })).toBe(user);
      expect(mockUpdateOne).not.toHaveBeenCalled();
    });

    test('writes the missing fields and returns the updated account', async () => {
      const result = await backfillOAuthProfile(makeUser(), { firstName: 'Ada' });

      expect(mockUpdateOne).toHaveBeenCalledWith({ _id: USER_ID }, { $set: { firstName: 'Ada' } });
      expect(result).toEqual(expect.objectContaining({ firstName: 'Ada' }));
    });
  });

  describe('linkOAuthProvider', () => {
    test('links only an active account not linked to another provider account', async () => {
      const result = await linkOAuthProvider(makeUser(), 'google', 'google-id', {
        lastName: 'Lovelace',
      });

      expect(mockUpdateOne).toHaveBeenCalledWith(
        {
          _id: USER_ID,
          status: { $nin: ['deleted', 'disabled'] },
          $or: [
            { 'authMethods.google.id': { $exists: false } },
            { 'authMethods.google.id': 'google-id' },
          ],
        },
        { $set: { 'authMethods.google.id': 'google-id', lastName: 'Lovelace' } }
      );
      expect(result).toEqual(
        expect.objectContaining({
          lastName: 'Lovelace',
          authMethods: { password: { hash: 'h' }, google: { id: 'google-id' } },
        })
      );
    });

    test('returns null when the update matches no account', async () => {
      mockUpdateOne.mockResolvedValue({ matchedCount: 0 });

      expect(await linkOAuthProvider(makeUser(), 'google', 'google-id', {})).toBeNull();
    });
  });
});
