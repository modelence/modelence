import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { MongoError } from 'mongodb';

const mockUpsertOne = vi.fn();
const mockUpdateOne = vi.fn();
const mockDeleteOne = vi.fn();
const mockFindOne = vi.fn();
const mockLogDebug = vi.fn();
const mockSeconds = vi.fn((value: number) => value * 1000);
const mockRandomBytes = vi.fn(() => ({
  toString: () => 'instance-1',
}));

vi.doMock('./db', () => ({
  locksCollection: {
    upsertOne: mockUpsertOne,
    updateOne: mockUpdateOne,
    deleteOne: mockDeleteOne,
    findOne: mockFindOne,
  },
}));

vi.doMock('../telemetry', () => ({
  logDebug: mockLogDebug,
}));

vi.doMock('@/time', () => ({
  time: {
    seconds: mockSeconds,
  },
}));

vi.doMock('crypto', () => ({
  randomBytes: mockRandomBytes,
}));

const helpers = await import('./helpers');
const { acquireLock, releaseLock } = helpers;

describe('lock/helpers', () => {
  let dateSpy: MockInstance<typeof Date.now>;

  beforeEach(() => {
    vi.clearAllMocks();
    dateSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
  });

  afterEach(() => {
    dateSpy.mockRestore();
  });

  test('acquireLock stores success in cache and skips redundant DB calls', async () => {
    mockUpsertOne.mockResolvedValueOnce({ upsertedCount: 1, modifiedCount: 0 } as never);

    const first = await acquireLock('job');
    expect(first).toBe(true);
    expect(mockUpsertOne).toHaveBeenCalledTimes(1);
    expect(mockUpsertOne).toHaveBeenCalledWith(
      {
        _id: 'job',
        $or: [{ instanceId: 'instance-1' }, { acquiredAt: { $lt: new Date(970_000) } }],
      },
      {
        $set: {
          resource: 'job',
          instanceId: 'instance-1',
          acquiredAt: expect.any(Date),
        },
        $setOnInsert: {
          _id: 'job',
        },
      }
    );

    const second = await acquireLock('job');
    expect(second).toBe(true);
    expect(mockUpsertOne).toHaveBeenCalledTimes(1);
    expect(mockLogDebug).toHaveBeenCalledWith('Lock acquired: job', expect.any(Object));
  });

  test('releaseLock removes cache entry and frees lock for future acquisitions', async () => {
    mockUpsertOne
      .mockResolvedValueOnce({ upsertedCount: 1, modifiedCount: 0 } as never)
      .mockResolvedValueOnce({
        upsertedCount: 1,
        modifiedCount: 0,
      } as never);
    mockDeleteOne.mockResolvedValue({ deletedCount: 1 } as never);

    expect(await acquireLock('cleanup')).toBe(true);
    expect(await releaseLock('cleanup')).toBe(true);

    expect(await acquireLock('cleanup')).toBe(true);
    expect(mockUpsertOne).toHaveBeenCalledTimes(2);
    expect(mockDeleteOne).toHaveBeenCalledWith({
      _id: 'cleanup',
      instanceId: 'instance-1',
    });
  });

  test('acquireLock migrates legacy lock to _id during upgrade collisions', async () => {
    const duplicateResource = new MongoError('dup resource') as MongoError & {
      code: number;
      keyPattern: Record<string, unknown>;
    };
    duplicateResource.code = 11000;
    duplicateResource.keyPattern = { resource: 1 };

    mockUpsertOne
      .mockRejectedValueOnce(duplicateResource as never)
      .mockResolvedValueOnce({ upsertedCount: 1, modifiedCount: 0 } as never);
    mockDeleteOne.mockResolvedValueOnce({ deletedCount: 1 } as never);

    const acquired = await acquireLock('legacy');
    expect(acquired).toBe(true);

    expect(mockUpsertOne).toHaveBeenNthCalledWith(
      1,
      {
        _id: 'legacy',
        $or: [{ instanceId: 'instance-1' }, { acquiredAt: { $lt: new Date(970_000) } }],
      },
      {
        $set: {
          resource: 'legacy',
          instanceId: 'instance-1',
          acquiredAt: expect.any(Date),
        },
        $setOnInsert: {
          _id: 'legacy',
        },
      }
    );
    expect(mockDeleteOne).toHaveBeenCalledWith({
      resource: 'legacy',
      _id: { $ne: 'legacy' },
      $or: [{ instanceId: 'instance-1' }, { acquiredAt: { $lt: new Date(970_000) } }],
    });
    expect(mockUpsertOne).toHaveBeenNthCalledWith(
      2,
      {
        _id: 'legacy',
        $or: [{ instanceId: 'instance-1' }, { acquiredAt: { $lt: new Date(970_000) } }],
      },
      {
        $set: {
          resource: 'legacy',
          instanceId: 'instance-1',
          acquiredAt: expect.any(Date),
        },
        $setOnInsert: {
          _id: 'legacy',
        },
      }
    );
  });

  test('acquireLock infers legacy fallback when duplicate key pattern is missing', async () => {
    const duplicateWithoutPattern = new MongoError('dup key') as MongoError & {
      code: number;
    };
    duplicateWithoutPattern.code = 11000;

    mockFindOne.mockResolvedValueOnce({ _id: 'legacy-id', resource: 'legacy-no-pattern' } as never);
    mockUpsertOne
      .mockRejectedValueOnce(duplicateWithoutPattern as never)
      .mockResolvedValueOnce({ upsertedCount: 1, modifiedCount: 0 } as never);
    mockDeleteOne.mockResolvedValueOnce({ deletedCount: 1 } as never);

    const acquired = await acquireLock('legacy-no-pattern');
    expect(acquired).toBe(true);
    expect(mockFindOne).toHaveBeenCalledWith({ resource: 'legacy-no-pattern' });
    expect(mockDeleteOne).toHaveBeenCalledWith({
      resource: 'legacy-no-pattern',
      _id: { $ne: 'legacy-no-pattern' },
      $or: [{ instanceId: 'instance-1' }, { acquiredAt: { $lt: new Date(970_000) } }],
    });
    expect(mockUpsertOne).toHaveBeenCalledTimes(2);
  });

  test('acquireLock returns false when legacy lock cannot be deleted during migration', async () => {
    const duplicateResource = new MongoError('dup resource') as MongoError & {
      code: number;
      keyPattern: Record<string, unknown>;
    };
    duplicateResource.code = 11000;
    duplicateResource.keyPattern = { resource: 1 };

    mockUpsertOne.mockRejectedValueOnce(duplicateResource as never);
    mockDeleteOne.mockResolvedValueOnce({ deletedCount: 0 } as never);

    const acquired = await acquireLock('legacy-blocked');
    expect(acquired).toBe(false);
    expect(mockUpsertOne).toHaveBeenCalledTimes(1);
  });

  test('acquireLock caches failed attempts and logs failure when _id lock is held', async () => {
    const duplicateId = new MongoError('dup id') as MongoError & {
      code: number;
      keyPattern: Record<string, unknown>;
    };
    duplicateId.code = 11000;
    duplicateId.keyPattern = { _id: 1 };

    mockUpsertOne.mockRejectedValue(duplicateId as never);

    const first = await acquireLock('busy');
    expect(first).toBe(false);
    expect(mockLogDebug).toHaveBeenCalledWith(
      'Failed to acquire lock (already held): busy',
      expect.objectContaining({ resource: 'busy' })
    );

    const second = await acquireLock('busy');
    expect(second).toBe(false);
    expect(mockUpsertOne).toHaveBeenCalledTimes(1);
  });

  test('acquireLock refreshes lock with heartbeat and releaseLock stops it', async () => {
    vi.useFakeTimers();

    try {
      mockUpsertOne.mockResolvedValueOnce({ upsertedCount: 1, modifiedCount: 0 } as never);
      mockUpdateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 } as never);
      mockDeleteOne.mockResolvedValue({ deletedCount: 1 } as never);

      const acquired = await acquireLock('heartbeat', {
        lockDuration: 3_000,
        heartbeat: true,
      });

      expect(acquired).toBe(true);
      expect(mockUpsertOne).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1000);
      expect(mockUpdateOne).toHaveBeenCalledTimes(1);
      expect(mockUpdateOne).toHaveBeenCalledWith(
        { _id: 'heartbeat', instanceId: 'instance-1' },
        { $set: { acquiredAt: expect.any(Date) } }
      );
      expect(mockUpsertOne).toHaveBeenCalledTimes(1);

      await releaseLock('heartbeat');
      await vi.advanceTimersByTimeAsync(3000);

      expect(mockUpdateOne).toHaveBeenCalledTimes(1);
      expect(mockDeleteOne).toHaveBeenCalledWith({
        _id: 'heartbeat',
        instanceId: 'instance-1',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test('releaseLock fences in-flight heartbeat refresh without resurrecting lock or poisoning cache', async () => {
    vi.useFakeTimers();

    try {
      let resolveRefresh!: (val: { matchedCount: number; modifiedCount: number }) => void;
      mockUpsertOne
        .mockResolvedValueOnce({ upsertedCount: 1, modifiedCount: 0 } as never)
        .mockResolvedValueOnce({ upsertedCount: 1, modifiedCount: 0 } as never);
      mockUpdateOne.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
          })
      );
      mockDeleteOne.mockResolvedValue({ deletedCount: 1 } as never);

      expect(
        await acquireLock('race-lock', {
          lockDuration: 3_000,
          heartbeat: true,
        })
      ).toBe(true);

      // Fire first heartbeat refresh; keep updateOne pending while releaseLock starts.
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockUpdateOne).toHaveBeenCalledTimes(1);

      let releaseResolved = false;
      const releasePromise = releaseLock('race-lock').then((res) => {
        releaseResolved = true;
        return res;
      });
      await Promise.resolve();

      // releaseLock waits for the in-flight refresh before deleting the DB lock row.
      expect(releaseResolved).toBe(false);
      expect(mockDeleteOne).not.toHaveBeenCalled();

      resolveRefresh({ matchedCount: 1, modifiedCount: 1 });
      expect(await releasePromise).toBe(true);
      expect(mockDeleteOne).toHaveBeenCalledTimes(1);
      expect(mockUpsertOne).toHaveBeenCalledTimes(1);

      // lockCache must stay cleared rather than repopulated by the stale refresh.
      expect(await acquireLock('race-lock')).toBe(true);
      expect(mockUpsertOne).toHaveBeenCalledTimes(2);
    } finally {
      await releaseLock('race-lock');
      vi.useRealTimers();
    }
  });

  test('stale stopped heartbeat settling after re-acquire does not delete new heartbeat timer', async () => {
    vi.useFakeTimers();

    try {
      let resolveOldRefresh!: (val: { matchedCount: number; modifiedCount: number }) => void;
      mockUpsertOne.mockResolvedValue({ upsertedCount: 1, modifiedCount: 0 } as never);
      mockUpdateOne
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveOldRefresh = resolve;
            })
        )
        .mockResolvedValue({ matchedCount: 1, modifiedCount: 1 } as never);
      mockDeleteOne.mockResolvedValue({ deletedCount: 1 } as never);

      expect(
        await acquireLock('reacquire-lock', {
          lockDuration: 3_000,
          heartbeat: true,
        })
      ).toBe(true);

      // Trigger first heartbeat refresh, then release and immediately re-acquire without awaiting.
      await vi.advanceTimersByTimeAsync(1000);
      const releasePromise = releaseLock('reacquire-lock');
      expect(
        await acquireLock('reacquire-lock', {
          lockDuration: 3_000,
          heartbeat: true,
          bypassCache: true,
        })
      ).toBe(true);

      // Old refresh resolves after the new heartbeat is registered in lockHeartbeats.
      resolveOldRefresh({ matchedCount: 1, modifiedCount: 1 });
      await releasePromise;

      // Second releaseLock must still find and stop the new heartbeat timer.
      await releaseLock('reacquire-lock');
      const updatesAfterRelease = mockUpdateOne.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5000);
      expect(mockUpdateOne).toHaveBeenCalledTimes(updatesAfterRelease);
    } finally {
      vi.useRealTimers();
    }
  });

  test('stops heartbeat when lock is no longer held in DB', async () => {
    vi.useFakeTimers();

    try {
      mockUpsertOne.mockResolvedValueOnce({ upsertedCount: 1, modifiedCount: 0 } as never);
      mockUpdateOne.mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 } as never);

      expect(
        await acquireLock('lost-lock', {
          lockDuration: 3_000,
          heartbeat: true,
        })
      ).toBe(true);

      await vi.advanceTimersByTimeAsync(1000);
      expect(mockUpdateOne).toHaveBeenCalledTimes(1);
      expect(mockLogDebug).toHaveBeenCalledWith('Lost lock while refreshing heartbeat: lost-lock', {
        source: 'lock',
        resource: 'lost-lock',
        instanceId: 'instance-1',
      });

      await vi.advanceTimersByTimeAsync(3000);
      expect(mockUpdateOne).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('releaseLock falls back to legacy deletion for pre-upgrade lock documents', async () => {
    mockDeleteOne
      .mockResolvedValueOnce({ deletedCount: 0 } as never)
      .mockResolvedValueOnce({ deletedCount: 1 } as never);

    const released = await releaseLock('legacy-release');
    expect(released).toBe(true);
    expect(mockDeleteOne).toHaveBeenNthCalledWith(1, {
      _id: 'legacy-release',
      instanceId: 'instance-1',
    });
    expect(mockDeleteOne).toHaveBeenNthCalledWith(2, {
      resource: 'legacy-release',
      instanceId: 'instance-1',
    });
  });

  test('releaseLock returns false when DB operation throws', async () => {
    mockDeleteOne.mockRejectedValue(new Error('delete failed') as never);

    await expect(releaseLock('release-error')).resolves.toBe(false);
  });

  test('acquireLock returns false when DB operation throws', async () => {
    mockUpsertOne.mockRejectedValue(new Error('db down') as never);

    const result = await acquireLock('error');
    expect(result).toBe(false);
    expect(mockLogDebug).toHaveBeenCalledWith(
      'Failed to acquire lock (already held): error',
      expect.objectContaining({ resource: 'error' })
    );
  });
});
