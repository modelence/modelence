import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Mock, MockInstance } from 'vitest';

const mockSeconds = vi.fn((value: number) => value * 1000);
const mockMinutes = vi.fn((value: number) => value * 60 * 1000);
const mockDays = vi.fn((value: number) => value * 24 * 60 * 60 * 1000);
const mockCaptureError = vi.fn();
const mockLogError = vi.fn();
const mockAcquireLock: Mock = vi.fn();
const mockGetMongodbUri = vi.fn();

const cronStoreMocks: { fetch: Mock; upsertOne: Mock } = {
  fetch: vi.fn(),
  upsertOne: vi.fn(),
};

function registerMocks() {
  vi.doMock('../time', () => ({
    time: {
      seconds: mockSeconds,
      minutes: mockMinutes,
      days: mockDays,
    },
  }));

  vi.doMock('@/telemetry', () => ({
    captureError: mockCaptureError,
    logError: mockLogError,
  }));

  vi.doMock('../data/store', () => ({
    Store: vi.fn().mockImplementation(() => cronStoreMocks),
  }));

  vi.doMock('../lock/helpers', () => ({
    acquireLock: mockAcquireLock,
  }));

  vi.doMock('@/db/client', () => ({
    getMongodbUri: mockGetMongodbUri,
  }));
}

describe('cron/jobs', () => {
  let defineCronJob: typeof import('./jobs').defineCronJob;
  let startCronJobs: typeof import('./jobs').startCronJobs;
  let getCronJobsMetadata: typeof import('./jobs').getCronJobsMetadata;
  let intervalCallback: (() => Promise<void>) | null;
  let intervalDelay: number | undefined;
  let setIntervalMock: MockInstance;

  let consoleErrorSpy: MockInstance;

  beforeEach(async () => {
    vi.resetModules();
    mockCaptureError.mockClear();
    mockLogError.mockClear();
    Object.assign(cronStoreMocks, {
      fetch: vi.fn(),
      upsertOne: vi.fn().mockResolvedValue(undefined as never),
    });
    mockGetMongodbUri.mockReturnValue('mongodb://localhost:27017/test');
    mockAcquireLock.mockClear().mockResolvedValue(true as never);
    intervalCallback = null;
    intervalDelay = undefined;
    setIntervalMock = vi.spyOn(global, 'setInterval').mockImplementation(((
      handler: TimerHandler,
      timeout?: number
    ) => {
      intervalCallback = handler as () => Promise<void>;
      intervalDelay = timeout;
      return 123 as unknown as NodeJS.Timeout;
    }) as unknown as typeof setInterval);
    registerMocks();
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    ({ defineCronJob, startCronJobs, getCronJobsMetadata } = await import('./jobs'));
  });

  afterEach(() => {
    setIntervalMock.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  test('defineCronJob registers metadata and prevents duplicates', () => {
    defineCronJob('nightlyCleanup', {
      description: 'cleanup',
      interval: mockSeconds(10),
      timeout: mockMinutes(2),
      handler: async () => {},
    });

    expect(getCronJobsMetadata()).toEqual([
      {
        alias: 'nightlyCleanup',
        description: 'cleanup',
        interval: 10_000,
        timeout: 120_000,
      },
    ]);

    expect(() =>
      defineCronJob('nightlyCleanup', {
        description: 'duplicate',
        interval: mockSeconds(10),
        handler: async () => {},
      })
    ).toThrow("Duplicate cron job declaration: 'nightlyCleanup' already exists");
  });

  test('defineCronJob accepts aliases that match Object.prototype members', () => {
    for (const alias of ['constructor', 'toString', 'hasOwnProperty']) {
      expect(() =>
        defineCronJob(alias, {
          interval: mockSeconds(10),
          handler: async () => {},
        })
      ).not.toThrow();
    }
  });

  test('startCronJobs initializes schedule, fetches last run, and sets interval', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    cronStoreMocks.fetch.mockResolvedValue([] as never);

    defineCronJob('nightlyCleanup', {
      description: 'cleanup',
      interval: mockSeconds(10),
      handler: async () => {},
    });

    await startCronJobs();

    expect(cronStoreMocks.fetch).toHaveBeenCalledWith({
      alias: { $in: ['nightlyCleanup'] },
    });
    expect(intervalDelay).toBe(mockSeconds(1));
    expect(intervalCallback).toBeTruthy();

    await expect(startCronJobs()).rejects.toThrow('Cron jobs already started');
    (Date.now as Mock).mockRestore();
  });

  test('startCronJobs skips starting cron jobs and logs message when MongoDB URI is not set', async () => {
    mockGetMongodbUri.mockReturnValue('');
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    defineCronJob('noDbJob', {
      description: 'no db',
      interval: mockSeconds(10),
      handler: async () => {},
    });

    await startCronJobs();

    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('MongoDB URI is not configured')
    );
    expect(cronStoreMocks.fetch).not.toHaveBeenCalled();
    expect(setIntervalMock).not.toHaveBeenCalled();
    consoleLogSpy.mockRestore();
  });

  test('startCronJobs uses lastStartDate from DB when present to schedule next run', async () => {
    const now = 1_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const lastRun = new Date(now - 5_000);
    cronStoreMocks.fetch.mockResolvedValueOnce([
      { alias: 'existingJob', lastStartDate: lastRun },
    ] as never);

    defineCronJob('existingJob', {
      interval: mockSeconds(10),
      handler: async () => {},
    });

    await startCronJobs();

    expect(cronStoreMocks.fetch).toHaveBeenCalledWith({
      alias: { $in: ['existingJob'] },
    });
    expect(intervalDelay).toBe(mockSeconds(1));
    (Date.now as Mock).mockRestore();
  });

  test('startCronJobs no-ops when no cron jobs defined', async () => {
    await startCronJobs();
    expect(cronStoreMocks.fetch).not.toHaveBeenCalled();
    expect(setIntervalMock).not.toHaveBeenCalled();
  });

  describe('refreshing due jobs', () => {
    const alias = 'cleanup';
    const startTs = 1_000_000;
    const handler = vi.fn(async () => {});
    let clock: MockInstance;

    beforeEach(() => {
      clock = vi.spyOn(Date, 'now').mockReturnValue(startTs);
      handler.mockClear();
      cronStoreMocks.fetch.mockResolvedValue([]);
      defineCronJob(alias, { interval: 10_000, handler });
    });

    afterEach(() => clock.mockRestore());

    async function tickAt(ts: number) {
      clock.mockReturnValue(ts);
      await intervalCallback?.();
      await Promise.resolve();
    }

    test.each([false, true])(
      'waits for the next interval after another owner ran the job (previous lock result: %s)',
      async (hadLock) => {
        cronStoreMocks.fetch.mockResolvedValue([{ alias, lastStartDate: new Date(startTs) }]);
        await startCronJobs();
        mockAcquireLock.mockResolvedValue(hadLock);
        await tickAt(startTs + 1000);
        expect(cronStoreMocks.fetch).toHaveBeenCalledTimes(1);

        // Another instance ran the job while this scheduler's state was stale.
        cronStoreMocks.fetch.mockResolvedValue([
          { alias, lastStartDate: new Date(startTs + 40_000) },
        ]);
        mockAcquireLock.mockResolvedValue(true);
        await tickAt(startTs + 41_000);
        await tickAt(startTs + 49_000);
        expect(handler).not.toHaveBeenCalled();
        expect(cronStoreMocks.upsertOne).not.toHaveBeenCalled();

        await tickAt(startTs + 50_000);
        expect(handler).toHaveBeenCalledTimes(1);
        expect(cronStoreMocks.upsertOne).toHaveBeenCalledWith(
          { alias },
          { $set: { lastStartDate: new Date(startTs + 50_000) }, $setOnInsert: { alias } }
        );
      }
    );

    test('skips the job when refreshing its schedule fails, then retries', async () => {
      await startCronJobs();
      const error = new Error('schedule read failed');
      cronStoreMocks.fetch.mockRejectedValueOnce(error);

      await tickAt(startTs);
      expect(handler).not.toHaveBeenCalled();
      expect(cronStoreMocks.upsertOne).not.toHaveBeenCalled();
      expect(mockLogError).toHaveBeenCalledWith('Error refreshing cron job schedules:', { error });
      expect(mockCaptureError).not.toHaveBeenCalled();

      await tickAt(startTs + 1000);
      expect(handler).toHaveBeenCalledTimes(1);
    });

    test('stops renewing the lock while a schedule read is pending', async () => {
      await startCronJobs();
      let finishRead!: (records: []) => void;
      cronStoreMocks.fetch.mockReturnValueOnce(
        new Promise<[]>((resolve) => {
          finishRead = resolve;
        })
      );

      const pendingTick = intervalCallback?.();
      await Promise.resolve();
      await tickAt(startTs + 1000);
      await tickAt(startTs + 10_000);
      expect(mockAcquireLock).toHaveBeenCalledTimes(1);
      expect(cronStoreMocks.fetch).toHaveBeenCalledTimes(2);
      expect(handler).not.toHaveBeenCalled();

      finishRead([]);
      await pendingTick;
      expect(handler).not.toHaveBeenCalled();

      await tickAt(startTs + 11_000);
      expect(handler).toHaveBeenCalledTimes(1);
    });

    test('does not stack concurrent acquireLock calls when lock acquisition exceeds 1s', async () => {
      await startCronJobs();
      let resolveLock!: (owned: boolean) => void;
      mockAcquireLock.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveLock = resolve;
          })
      );

      const pendingTick = intervalCallback?.();
      await Promise.resolve();
      await tickAt(startTs + 1000);
      await tickAt(startTs + 2000);
      expect(mockAcquireLock).toHaveBeenCalledTimes(1);
      expect(handler).not.toHaveBeenCalled();

      resolveLock(true);
      await pendingTick;
      expect(handler).toHaveBeenCalledTimes(1);
    });

    test('recovers when acquireLock throws on a tick', async () => {
      await startCronJobs();
      const lockError = new Error('lock store temporarily unavailable');
      mockAcquireLock.mockRejectedValueOnce(lockError);

      await tickAt(startTs);
      expect(handler).not.toHaveBeenCalled();
      expect(mockLogError).toHaveBeenCalledWith('Error acquiring cron lock:', { error: lockError });

      await tickAt(startTs + 1000);
      expect(handler).toHaveBeenCalledTimes(1);
    });

    test('keeps cron interval alive and initializes schedules on next tick if startup fetch fails', async () => {
      const startupError = new Error('initial mongo timeout');
      cronStoreMocks.fetch.mockRejectedValueOnce(startupError);

      await startCronJobs();

      expect(intervalDelay).toBe(mockSeconds(1));
      expect(intervalCallback).toBeTruthy();
      expect(mockLogError).toHaveBeenCalledWith('Error initializing cron job schedules:', {
        error: startupError,
      });

      await tickAt(startTs + 1000);
      expect(cronStoreMocks.fetch).toHaveBeenCalledTimes(2);
      expect(handler).toHaveBeenCalledTimes(1);
    });
  });

  test('cron loop executes job handler and records completion using upsertOne', async () => {
    const handler = vi.fn(async () => {});
    cronStoreMocks.fetch.mockResolvedValue([] as never);
    defineCronJob('hourly', {
      description: '',
      interval: mockSeconds(10),
      handler,
    });

    await startCronJobs();
    await intervalCallback?.();
    await Promise.resolve();

    expect(mockAcquireLock).toHaveBeenCalled();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(cronStoreMocks.upsertOne).toHaveBeenCalledWith(
      { alias: 'hourly' },
      {
        $set: { lastStartDate: expect.any(Date) },
        $setOnInsert: { alias: 'hourly' },
      }
    );
    expect(mockCaptureError).not.toHaveBeenCalled();
  });

  test('cron loop prints errors once and continues schedule', async () => {
    const error = new Error('boom');
    const handler = vi.fn(async () => {
      throw error;
    });
    cronStoreMocks.fetch.mockResolvedValue([] as never);
    defineCronJob('hourly', {
      description: '',
      interval: mockSeconds(10),
      handler,
    });

    await startCronJobs();
    await intervalCallback?.();
    await Promise.resolve();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(mockLogError).toHaveBeenCalledTimes(1);
    expect(mockLogError).toHaveBeenCalledWith('Error in cron job:', { error, alias: 'hourly' });
    expect(mockCaptureError).not.toHaveBeenCalled();
  });

  test('cron loop recovers when the lastStartDate write fails', async () => {
    const handler = vi.fn(async () => {});
    cronStoreMocks.fetch.mockResolvedValue([] as never);
    cronStoreMocks.upsertOne.mockRejectedValue(new Error('write failed') as never);
    defineCronJob('hourly', {
      description: '',
      interval: mockSeconds(10),
      handler,
    });

    await startCronJobs();
    await intervalCallback?.();
    await Promise.resolve();
    await Promise.resolve();

    // With the write outside the try/catch, its rejection escaped runCronJob,
    // so the error was never reported and isRunning was left true, wedging the
    // job until its timeout. It must be caught and reported.
    expect(mockLogError).toHaveBeenCalledWith('Error in cron job:', {
      error: expect.objectContaining({ message: 'write failed' }),
      alias: 'hourly',
    });
  });

  test('cron loop reports a timeout when a job runs past its timeout limit', async () => {
    let resolveHandler: () => void;
    const handlerPromise = new Promise<void>((resolve) => {
      resolveHandler = resolve;
    });
    const handler = vi.fn(async () => {
      await handlerPromise;
    });

    cronStoreMocks.fetch.mockResolvedValue([] as never);
    defineCronJob('timeoutJob', {
      interval: mockSeconds(10),
      timeout: 5000,
      handler,
    });

    await startCronJobs();

    const startTs = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(startTs);
    await intervalCallback?.();

    (Date.now as Mock).mockReturnValue(startTs + 6000);
    await intervalCallback?.();

    expect(mockLogError).toHaveBeenCalledWith('Cron job timed out and is still running:', {
      alias: 'timeoutJob',
      timeoutMs: 5000,
      elapsedMs: 6000,
    });

    resolveHandler!();
    (Date.now as Mock).mockRestore();
  });

  describe('timed-out jobs', () => {
    const startTs = 1_000_000;

    function flushPromises() {
      return new Promise((resolve) => setImmediate(resolve));
    }

    async function tickAt(ts: number) {
      (Date.now as Mock).mockReturnValue(ts);
      await intervalCallback?.();
      // runCronJob calls the handler after awaiting the lastStartDate write.
      await flushPromises();
    }

    function getTimeoutReports() {
      return mockLogError.mock.calls
        .filter(([message]) => message === 'Cron job timed out and is still running:')
        .map(([, args]) => args);
    }

    function countTimeoutErrors() {
      return getTimeoutReports().length;
    }

    beforeEach(() => {
      vi.spyOn(Date, 'now').mockReturnValue(startTs);
      cronStoreMocks.fetch.mockResolvedValue([] as never);
    });

    afterEach(() => {
      (Date.now as Mock).mockRestore();
    });

    test('are not restarted while their handler is still running', async () => {
      let resolveHandler!: () => void;
      const handlerPromise = new Promise<void>((resolve) => {
        resolveHandler = resolve;
      });
      const handler = vi.fn(() => handlerPromise);
      defineCronJob('hungJob', { interval: mockSeconds(10), timeout: 5000, handler });

      await startCronJobs();
      await tickAt(startTs);
      // Past the timeout, then the next tick, then past the interval twice over.
      for (const offset of [6000, 7000, 11_000, 23_000]) {
        await tickAt(startTs + offset);
      }

      expect(handler).toHaveBeenCalledTimes(1);

      resolveHandler();
      await handlerPromise;
    });

    test('report the timeout once per timeout period while still running', async () => {
      let resolveHandler!: () => void;
      const handlerPromise = new Promise<void>((resolve) => {
        resolveHandler = resolve;
      });
      defineCronJob('hungJob', {
        interval: mockSeconds(10),
        timeout: 5000,
        handler: vi.fn(() => handlerPromise),
      });

      await startCronJobs();
      await tickAt(startTs);
      for (const offset of [6000, 7000, 11_000]) {
        await tickAt(startTs + offset);
      }
      expect(countTimeoutErrors()).toBe(1);

      for (const offset of [12_000, 13_000, 17_000, 18_000]) {
        await tickAt(startTs + offset);
      }
      expect(countTimeoutErrors()).toBe(3);
      expect(getTimeoutReports().at(-1)).toMatchObject({ elapsedMs: 18_000 });

      resolveHandler();
      await handlerPromise;
    });

    test.each(['success', 'error'] as const)(
      'are rescheduled once their handler finally settles (%s)',
      async (outcome) => {
        let settleFirstRun!: () => void;
        const firstRun = new Promise<void>((resolve, reject) => {
          settleFirstRun = () =>
            outcome === 'error' ? reject(new Error('first run failed')) : resolve();
        });
        let resolveSecondRun!: () => void;
        const secondRun = new Promise<void>((resolve) => {
          resolveSecondRun = resolve;
        });
        const handler = vi
          .fn()
          .mockImplementationOnce(() => firstRun)
          .mockImplementationOnce(() => secondRun);
        defineCronJob('hungJob', { interval: mockSeconds(10), timeout: 5000, handler });

        await startCronJobs();
        await tickAt(startTs);
        await tickAt(startTs + 6000);
        expect(countTimeoutErrors()).toBe(1);

        settleFirstRun();
        await flushPromises();
        // The next run was due at startTs + 10s, so it starts on the next tick.
        await tickAt(startTs + 20_000);
        expect(handler).toHaveBeenCalledTimes(2);

        // The new run gets its own timeout.
        await tickAt(startTs + 26_000);
        expect(countTimeoutErrors()).toBe(2);

        resolveSecondRun();
        await secondRun;
      }
    );
  });
});
