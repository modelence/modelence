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

      // Fire first heartbeat refresh; keep updateOne pending while releaseLock runs.
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockUpdateOne).toHaveBeenCalledTimes(1);

      expect(await releaseLock('race-lock')).toBe(true);
      expect(mockDeleteOne).toHaveBeenCalledTimes(1);
      expect(mockUpsertOne).toHaveBeenCalledTimes(1);

      // Late refresh settles after releaseLock without resurrecting DB doc or poisoning lockCache.
      resolveRefresh({ matchedCount: 1, modifiedCount: 1 });
      await Promise.resolve();
      await Promise.resolve();

      expect(mockUpsertOne).toHaveBeenCalledTimes(1);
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

      // Trigger first heartbeat refresh, then release and re-acquire while the old updateOne is still pending.
      await vi.advanceTimersByTimeAsync(1000);
      expect(await releaseLock('reacquire-lock')).toBe(true);
      expect(
        await acquireLock('reacquire-lock', {
          lockDuration: 3_000,
          heartbeat: true,
        })
      ).toBe(true);

      // Old refresh resolves after the new heartbeat is registered in lockHeartbeats.
      resolveOldRefresh({ matchedCount: 1, modifiedCount: 1 });
      await Promise.resolve();
      await Promise.resolve();

      // New heartbeat timer must remain active in lockHeartbeats until explicitly released.
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockUpdateOne).toHaveBeenCalledTimes(2);

      // Second releaseLock must still find and stop the new heartbeat timer.
      await releaseLock('reacquire-lock');
      await vi.advanceTimersByTimeAsync(5000);
      expect(mockUpdateOne).toHaveBeenCalledTimes(2);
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

  test('keeps heartbeat alive across transient DB errors and recovers on subsequent tick', async () => {
    vi.useFakeTimers();

    try {
      const transientError = new Error('MongoNetworkTimeoutError');
      mockUpsertOne.mockResolvedValueOnce({ upsertedCount: 1, modifiedCount: 0 } as never);
      mockUpdateOne
        .mockRejectedValueOnce(transientError)
        .mockResolvedValue({ matchedCount: 1, modifiedCount: 1 } as never);
      mockDeleteOne.mockResolvedValue({ deletedCount: 1 } as never);

      expect(
        await acquireLock('transient-heartbeat', {
          lockDuration: 3_000,
          heartbeat: true,
        })
      ).toBe(true);

      await vi.advanceTimersByTimeAsync(1000);
      expect(mockUpdateOne).toHaveBeenCalledTimes(1);
      expect(mockLogDebug).toHaveBeenCalledWith(
        'Transient error while refreshing heartbeat for lock: transient-heartbeat',
        {
          source: 'lock',
          resource: 'transient-heartbeat',
          instanceId: 'instance-1',
          error: transientError,
        }
      );
      expect(mockLogDebug).not.toHaveBeenCalledWith(
        'Lost lock while refreshing heartbeat: transient-heartbeat',
        expect.anything()
      );

      // Next scheduled tick recovers and refreshes ownership.
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockUpdateOne).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1000);
      expect(mockUpdateOne).toHaveBeenCalledTimes(3);

      await releaseLock('transient-heartbeat');
      await vi.advanceTimersByTimeAsync(3000);
      expect(mockUpdateOne).toHaveBeenCalledTimes(3);
    } finally {
      await releaseLock('transient-heartbeat');
      vi.useRealTimers();
    }
  });

  test('stops heartbeat if a later tick after transient DB error finds lock lost', async () => {
    vi.useFakeTimers();

    try {
      mockUpsertOne.mockResolvedValueOnce({ upsertedCount: 1, modifiedCount: 0 } as never);
      mockUpdateOne
        .mockRejectedValueOnce(new Error('temporary glitch'))
        .mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 } as never);

      expect(
        await acquireLock('transient-then-lost', {
          lockDuration: 3_000,
          heartbeat: true,
        })
      ).toBe(true);

      await vi.advanceTimersByTimeAsync(1000);
      expect(mockUpdateOne).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1000);
      expect(mockUpdateOne).toHaveBeenCalledTimes(2);
      expect(mockLogDebug).toHaveBeenCalledWith(
        'Lost lock while refreshing heartbeat: transient-then-lost',
        {
          source: 'lock',
          resource: 'transient-then-lost',
          instanceId: 'instance-1',
        }
      );

      await vi.advanceTimersByTimeAsync(3000);
      expect(mockUpdateOne).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test('releaseLock fences in-flight heartbeat refresh that fails with transient DB error', async () => {
    vi.useFakeTimers();

    try {
      let rejectRefresh!: (reason?: unknown) => void;
      mockUpsertOne
        .mockResolvedValueOnce({ upsertedCount: 1, modifiedCount: 0 } as never)
        .mockResolvedValueOnce({ upsertedCount: 1, modifiedCount: 0 } as never);
      mockUpdateOne.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectRefresh = reject;
          })
      );
      mockDeleteOne.mockResolvedValue({ deletedCount: 1 } as never);

      expect(
        await acquireLock('fenced-error-lock', {
          lockDuration: 3_000,
          heartbeat: true,
        })
      ).toBe(true);

      await vi.advanceTimersByTimeAsync(1000);
      expect(mockUpdateOne).toHaveBeenCalledTimes(1);

      expect(await releaseLock('fenced-error-lock')).toBe(true);

      rejectRefresh(new Error('socket closed'));
      await Promise.resolve();
      await Promise.resolve();

      expect(mockLogDebug).not.toHaveBeenCalledWith(
        'Transient error while refreshing heartbeat for lock: fenced-error-lock',
        expect.anything()
      );
      expect(await acquireLock('fenced-error-lock')).toBe(true);
      expect(mockUpsertOne).toHaveBeenCalledTimes(2);
    } finally {
      await releaseLock('fenced-error-lock');
      vi.useRealTimers();
    }
  });

  test('acquireLock succeeds when the owner re-acquires within the same millisecond', async () => {
    mockUpsertOne
      .mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0, upsertedCount: 1 } as never)
      .mockResolvedValueOnce({ matchedCount: 1, modifiedCount: 0, upsertedCount: 0 } as never);

    expect(await acquireLock('same-ms', { bypassCache: true })).toBe(true);
    expect(await acquireLock('same-ms', { bypassCache: true })).toBe(true);

    // The cached result must also stay successful.
    expect(await acquireLock('same-ms')).toBe(true);
    expect(mockUpsertOne).toHaveBeenCalledTimes(2);
  });

  describe('when releaseLock runs while the acquireLock upsert is in flight', () => {
    type LockDoc = { _id: string; instanceId: string; acquiredAt: Date };
    let storedLock: LockDoc | null;
    let commitUpsert: () => void;

    beforeEach(() => {
      storedLock = null;

      const applyUpsert = (update: { $set: Omit<LockDoc, '_id'> }, _id: string) => {
        const matchedCount = storedLock ? 1 : 0;
        storedLock = { _id, ...update.$set };
        return { matchedCount, modifiedCount: matchedCount, upsertedCount: 1 - matchedCount };
      };

      // The first upsert reaches the DB only when commitUpsert is called.
      mockUpsertOne
        .mockImplementationOnce(
          (selector, update) =>
            new Promise((resolve) => {
              commitUpsert = () => resolve(applyUpsert(update, selector._id));
            })
        )
        .mockImplementationOnce(async (selector, update) => applyUpsert(update, selector._id));

      mockDeleteOne.mockImplementation(async (selector: Partial<LockDoc>) => {
        const isMatch =
          storedLock?._id === selector._id &&
          storedLock?.instanceId === selector.instanceId &&
          (!selector.acquiredAt ||
            storedLock?.acquiredAt.getTime() === selector.acquiredAt.getTime());
        if (isMatch) {
          storedLock = null;
        }
        return { deletedCount: isMatch ? 1 : 0 };
      });
    });

    afterEach(() => {
      mockUpsertOne.mockReset();
      mockDeleteOne.mockReset();
    });

    test('acquireLock deletes the lock it just wrote', async () => {
      const pending = acquireLock('orphan');
      await releaseLock('orphan');
      commitUpsert();

      expect(await pending).toBe(false);
      expect(mockDeleteOne).toHaveBeenLastCalledWith({
        _id: 'orphan',
        instanceId: 'instance-1',
        acquiredAt: new Date(1_000_000),
      });
      expect(storedLock).toBeNull();
    });

    test('rollback does not match a newer lock with the same instanceId', async () => {
      const pending = acquireLock('newer-doc');
      await releaseLock('newer-doc');
      commitUpsert();
      const newerLock = {
        _id: 'newer-doc',
        instanceId: 'instance-1',
        acquiredAt: new Date(1_000_005),
      };
      storedLock = newerLock;

      expect(await pending).toBe(false);
      expect(mockDeleteOne).toHaveBeenLastCalledWith({
        _id: 'newer-doc',
        instanceId: 'instance-1',
        acquiredAt: new Date(1_000_000),
      });
      expect(storedLock).toEqual(newerLock);
    });

    test('acquireLock keeps the lock when a later acquireLock already took it', async () => {
      const pending = acquireLock('retaken');
      await releaseLock('retaken');
      expect(await acquireLock('retaken')).toBe(true);
      commitUpsert();

      expect(await pending).toBe(false);
      expect(storedLock).toMatchObject({ _id: 'retaken', instanceId: 'instance-1' });
    });

    test('acquireLock still returns false when the rollback fails', async () => {
      const pending = acquireLock('rollback-error');
      await releaseLock('rollback-error');
      mockDeleteOne.mockRejectedValueOnce(new Error('delete failed') as never);
      commitUpsert();

      await expect(pending).resolves.toBe(false);
      expect(mockLogDebug).toHaveBeenCalledWith(
        'Failed to roll back released lock: rollback-error',
        expect.objectContaining({ resource: 'rollback-error' })
      );
    });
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
