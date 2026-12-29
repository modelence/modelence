import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mockAcquireLock = vi.fn();
const mockReleaseLock = vi.fn();
const mockLogInfo = vi.fn();
const mockLogError = vi.fn();
const mockFetch = vi.fn();
const mockUpsertOne = vi.fn();

vi.doMock('@/lock', () => ({
  acquireLock: mockAcquireLock,
  releaseLock: mockReleaseLock,
}));

vi.doMock('../telemetry', () => ({
  logInfo: mockLogInfo,
  logError: mockLogError,
}));

vi.doMock('./db', () => ({
  dbMigrations: {
    fetch: mockFetch,
    upsertOne: mockUpsertOne,
  },
  dbIndexUpdates: {},
}));

const migrationModule = await import('./index');
const { runMigrations, startMigrations } = migrationModule;

describe('migration/index', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAcquireLock.mockResolvedValue(true as never);
    mockFetch.mockResolvedValue([] as never);
    mockUpsertOne.mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('returns immediately when no migrations supplied', async () => {
    await runMigrations([]);

    expect(mockAcquireLock).not.toHaveBeenCalled();
    expect(mockLogInfo).not.toHaveBeenCalled();
  });

  test('skips execution when lock cannot be acquired', async () => {
    mockAcquireLock.mockResolvedValue(false as never);

    await runMigrations([{ version: 1, description: 'one', handler: async () => undefined }]);

    expect(mockAcquireLock).toHaveBeenCalledWith('migrations');
    expect(mockLogInfo).toHaveBeenCalledWith(
      'Another instance is running migrations. Skipping migration run.',
      { source: 'migrations' }
    );
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockReleaseLock).not.toHaveBeenCalled();
  });

  test('executes pending migrations and records completion', async () => {
    const handlerOne = vi.fn(async () => 'ran-one');
    const handlerTwo = vi.fn(async () => 'ran-two');
    mockFetch.mockResolvedValue([{ version: 1 }] as never);

    await runMigrations([
      { version: 1, description: 'first migration', handler: handlerOne },
      { version: 2, description: 'second migration', handler: handlerTwo },
    ]);

    expect(mockFetch).toHaveBeenCalledWith(
      { $or: [{ version: { $in: [1, 2] } }, { status: 'failed' }] },
      { projection: { version: 1, status: 1 } }
    );
    expect(handlerOne).not.toHaveBeenCalled();
    expect(handlerTwo).toHaveBeenCalledTimes(1);
    expect(mockUpsertOne).toHaveBeenCalledWith(
      { version: 2 },
      {
        $set: expect.objectContaining({
          version: 2,
          status: 'completed',
          description: 'second migration',
          output: 'ran-two',
        }),
      }
    );
    expect(mockLogInfo).toHaveBeenCalledWith('Migration v2 complete', {
      source: 'migrations',
    });
    expect(mockReleaseLock).toHaveBeenCalledWith('migrations');
  });

  test('executes out-of-order pending migrations in ascending version order without mutating input array', async () => {
    const order: number[] = [];
    const handlerThree = vi.fn(async () => {
      order.push(3);
      return 'ran-three';
    });
    const handlerOne = vi.fn(async () => {
      order.push(1);
      return 'ran-one';
    });
    const input = [
      { version: 3, description: 'third', handler: handlerThree },
      { version: 1, description: 'first', handler: handlerOne },
    ];

    await runMigrations(input);

    expect(order).toEqual([1, 3]);
    expect(input.map((migration) => migration.version)).toEqual([3, 1]);
    expect(mockAcquireLock).toHaveBeenCalledWith('migrations');
    expect(mockReleaseLock).toHaveBeenCalledWith('migrations');
  });

  test('stops before a higher version when a lower out-of-order migration fails', async () => {
    const handlerThree = vi.fn(async () => 'ran-three');
    const handlerOne = vi.fn(async () => {
      throw new Error('v1 failed');
    });

    await runMigrations([
      { version: 3, description: 'third', handler: handlerThree },
      { version: 1, description: 'first', handler: handlerOne },
    ]);

    expect(handlerOne).toHaveBeenCalledTimes(1);
    expect(handlerThree).not.toHaveBeenCalled();
    expect(mockUpsertOne).toHaveBeenCalledTimes(1);
    expect(mockUpsertOne).toHaveBeenCalledWith(
      { version: 1 },
      { $set: expect.objectContaining({ version: 1, status: 'failed', output: 'v1 failed' }) }
    );
  });

  test('blocks a higher version on restart without retrying the failed migration', async () => {
    mockFetch
      .mockResolvedValueOnce([{ version: 1, status: 'failed' }] as never)
      .mockResolvedValueOnce([] as never);
    const first = vi.fn();
    const second = vi.fn();

    await runMigrations([
      { version: 1, description: 'first', handler: first },
      { version: 2, description: 'second', handler: second },
    ]);

    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(mockUpsertOne).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenNthCalledWith(
      2,
      { status: 'completed' },
      { sort: { version: -1 }, limit: 1, projection: { version: 1 } }
    );
    expect(mockLogError).toHaveBeenCalledWith(
      'Migrations blocked by failed migration v1; delete or update its _modelenceMigrations record to continue',
      {
        source: 'migrations',
      }
    );
    expect(mockReleaseLock).toHaveBeenCalledWith('migrations');
  });

  test('does not block when a higher version already completed (failed v1, completed v2, pending v3)', async () => {
    mockFetch
      .mockResolvedValueOnce([
        { version: 1, status: 'failed' },
        { version: 2, status: 'completed' },
      ] as never)
      .mockResolvedValueOnce([{ version: 2 }] as never);
    const first = vi.fn();
    const second = vi.fn();
    const third = vi.fn(async () => 'ran-three');

    await runMigrations([
      { version: 1, description: 'first', handler: first },
      { version: 2, description: 'second', handler: second },
      { version: 3, description: 'third', handler: third },
    ]);

    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(third).toHaveBeenCalledTimes(1);
    expect(mockUpsertOne).toHaveBeenCalledTimes(1);
    expect(mockUpsertOne).toHaveBeenCalledWith(
      { version: 3 },
      { $set: expect.objectContaining({ version: 3, status: 'completed', output: 'ran-three' }) }
    );
    expect(mockLogError).not.toHaveBeenCalled();
    expect(mockReleaseLock).toHaveBeenCalledWith('migrations');
  });

  test('does not block when a removed higher version already completed', async () => {
    mockFetch
      .mockResolvedValueOnce([{ version: 1, status: 'failed' }] as never)
      .mockResolvedValueOnce([{ version: 2 }] as never);
    const third = vi.fn(async () => 'ran-three');

    await runMigrations([{ version: 3, description: 'third', handler: third }]);

    expect(third).toHaveBeenCalledTimes(1);
    expect(mockLogError).not.toHaveBeenCalled();
    expect(mockReleaseLock).toHaveBeenCalledWith('migrations');
  });

  test('runs lower pending versions even when a higher pending version appears earlier in the array', async () => {
    mockFetch
      .mockResolvedValueOnce([
        { version: 4, status: 'failed' },
        { version: 2, status: 'failed' },
      ] as never)
      .mockResolvedValueOnce([] as never);
    const first = vi.fn();
    const third = vi.fn();

    await runMigrations(
      [
        { version: 3, description: 'third', handler: third },
        { version: 1, description: 'first', handler: first },
      ],
      { lockMode: 'skip' }
    );

    expect(first).toHaveBeenCalledTimes(1);
    expect(third).not.toHaveBeenCalled();
    expect(mockLogError).toHaveBeenCalledTimes(1);
    expect(mockLogError).toHaveBeenCalledWith(
      'Migrations blocked by failed migration v2; delete or update its _modelenceMigrations record to continue',
      {
        source: 'migrations',
      }
    );
    expect(mockReleaseLock).not.toHaveBeenCalled();
  });

  test('supports lockMode skip without lock acquire/release', async () => {
    const handler = vi.fn(async () => 'ran');

    await runMigrations([{ version: 4, description: 'skip-lock', handler }], { lockMode: 'skip' });

    expect(mockAcquireLock).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(mockReleaseLock).not.toHaveBeenCalled();
  });

  test('records failed migration attempts', async () => {
    const handler = vi.fn(async () => {
      throw new Error('boom');
    });
    mockFetch.mockResolvedValue([] as never);

    await runMigrations([{ version: 3, description: 'unstable', handler }]);

    expect(handler).toHaveBeenCalled();
    expect(mockUpsertOne).toHaveBeenCalledWith(
      { version: 3 },
      {
        $set: expect.objectContaining({
          version: 3,
          status: 'failed',
          description: 'unstable',
          output: 'boom',
        }),
      }
    );
    expect(mockLogError).toHaveBeenCalledWith('Migration v3 is failed: boom', {
      source: 'migrations',
    });
  });

  test('stops running subsequent migrations after a failure', async () => {
    const handlerOne = vi.fn(async () => {
      throw new Error('v1 failed');
    });
    const handlerTwo = vi.fn(async () => 'ran-two');

    await runMigrations([
      { version: 1, description: 'first', handler: handlerOne },
      { version: 2, description: 'second', handler: handlerTwo },
    ]);

    expect(handlerOne).toHaveBeenCalledTimes(1);
    expect(handlerTwo).not.toHaveBeenCalled();
    expect(mockUpsertOne).toHaveBeenCalledTimes(1);
    expect(mockUpsertOne).toHaveBeenCalledWith(
      { version: 1 },
      { $set: expect.objectContaining({ version: 1, status: 'failed', output: 'v1 failed' }) }
    );
    expect(mockReleaseLock).toHaveBeenCalledWith('migrations');
  });

  test('stops at a later failure after earlier migrations complete', async () => {
    const handlerOne = vi.fn(async () => 'ran-one');
    const handlerTwo = vi.fn(async () => {
      throw new Error('v2 failed');
    });
    const handlerThree = vi.fn(async () => 'ran-three');

    await runMigrations([
      { version: 1, description: 'first', handler: handlerOne },
      { version: 2, description: 'second', handler: handlerTwo },
      { version: 3, description: 'third', handler: handlerThree },
    ]);

    expect(handlerThree).not.toHaveBeenCalled();
    expect(mockUpsertOne).toHaveBeenCalledTimes(2);
    expect(mockUpsertOne).toHaveBeenCalledWith(
      { version: 1 },
      { $set: expect.objectContaining({ status: 'completed' }) }
    );
    expect(mockUpsertOne).toHaveBeenCalledWith(
      { version: 2 },
      { $set: expect.objectContaining({ status: 'failed', output: 'v2 failed' }) }
    );
    expect(mockReleaseLock).toHaveBeenCalledWith('migrations');
  });

  test.each([
    ['a string', 'string failure', 'string failure'],
    ['a number', 42, '42'],
    ['undefined', undefined, 'undefined'],
  ])('records and stops on a migration that throws %s', async (_label, thrown, expected) => {
    const handlerOne = vi.fn(async () => {
      throw thrown;
    });
    const handlerTwo = vi.fn(async () => 'ran-two');

    await runMigrations([
      { version: 1, description: 'first', handler: handlerOne },
      { version: 2, description: 'second', handler: handlerTwo },
    ]);

    expect(handlerTwo).not.toHaveBeenCalled();
    expect(mockUpsertOne).toHaveBeenCalledWith(
      { version: 1 },
      { $set: expect.objectContaining({ version: 1, status: 'failed', output: expected }) }
    );
    expect(mockLogError).toHaveBeenCalledWith(`Migration v1 is failed: ${expected}`, {
      source: 'migrations',
    });
    expect(mockReleaseLock).toHaveBeenCalledWith('migrations');
  });

  test('releases lock if unexpected error occurs before migration loop', async () => {
    mockFetch.mockRejectedValue(new Error('db failure') as never);

    await expect(
      runMigrations([{ version: 1, description: 'one', handler: async () => undefined }])
    ).rejects.toThrow('db failure');

    expect(mockReleaseLock).toHaveBeenCalledWith('migrations');
  });

  test('startMigrations schedules execution and logs errors', async () => {
    vi.useFakeTimers();
    mockAcquireLock.mockRejectedValue(new Error('lock failure') as never);

    startMigrations([{ version: 1, description: 'one', handler: async () => undefined }]);

    expect(mockAcquireLock).not.toHaveBeenCalled();
    vi.runAllTimers();
    await Promise.resolve();
    await Promise.resolve();

    expect(mockAcquireLock).toHaveBeenCalledWith('migrations');
    expect(mockLogError).toHaveBeenCalledWith('Error running migrations:', {
      error: expect.any(Error),
    });
  });
});
