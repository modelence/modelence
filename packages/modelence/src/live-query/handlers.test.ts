import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Socket } from 'socket.io';

const mockLogError = vi.fn();
const mockAuthenticate = vi.fn();
const mockRunLiveMethod = vi.fn();

vi.doMock('@/telemetry', () => ({
  logError: mockLogError,
}));

vi.doMock('../auth', () => ({
  authenticate: mockAuthenticate,
}));

vi.doMock('../methods', () => ({
  runLiveMethod: mockRunLiveMethod,
}));

vi.doMock('../methods/serialize', () => ({
  getResponseTypeMap: vi.fn().mockReturnValue({}),
  sanitizeResult: vi.fn((val) => val),
}));

const { handleSubscribeLiveQuery, handleUnsubscribeLiveQuery, handleLiveQueryDisconnect } =
  await import('./handlers');

function createMockSocket(id = 'socket-1'): Socket {
  return {
    id,
    handshake: {
      address: '203.0.113.7',
      headers: { 'user-agent': 'test-agent' },
    },
    emit: vi.fn(),
  } as unknown as Socket;
}

describe('live-query/handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthenticate.mockResolvedValue({ session: null, user: null, roles: [] });
    mockRunLiveMethod.mockRejectedValue(new Error('stop after authentication'));
  });

  test('does not save a new session for a subscription with a missing or unknown token', async () => {
    const socket = createMockSocket('socket-1');

    await handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-1',
      method: 'todos.list',
      authToken: 'unknown-token',
    });

    // The subscription never returns a token to the client, so a new
    // session created here could never be used.
    expect(mockAuthenticate).toHaveBeenCalledWith('unknown-token', { persistNewSession: false });
  });

  test('authenticates a subscription without a token the same way', async () => {
    const socket = createMockSocket('socket-2');

    await handleSubscribeLiveQuery(socket, { subscriptionId: 'sub-2', method: 'todos.list' });

    expect(mockAuthenticate).toHaveBeenCalledWith(null, { persistNewSession: false });
  });

  test('logs structured error when liveData.fetch() fails', async () => {
    const socket = createMockSocket('socket-fetch-err');
    const fetchError = new Error('fetch failed');
    const mockLiveData = {
      fetch: vi.fn().mockRejectedValue(fetchError),
      watch: vi.fn().mockReturnValue(vi.fn()),
    };
    mockRunLiveMethod.mockResolvedValue(mockLiveData);

    await handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-fetch',
      method: 'testMethod',
      args: {},
    });

    await vi.waitFor(() => {
      expect(mockLogError).toHaveBeenCalledWith('[LiveQuery] Error fetching data', {
        method: 'testMethod',
        subscriptionId: 'sub-fetch',
        error: fetchError,
      });
    });

    expect(socket.emit).toHaveBeenCalledWith('liveQueryError', {
      subscriptionId: 'sub-fetch',
      error: 'fetch failed',
    });
  });

  test('sends the next update after a failed fetch on the same subscription', async () => {
    const socket = createMockSocket('socket-fetch-recovers');
    const cleanup = vi.fn();
    let publish: () => void = () => {};
    mockRunLiveMethod.mockResolvedValue({
      fetch: vi
        .fn()
        .mockResolvedValueOnce('first')
        .mockRejectedValueOnce(new Error('fetch failed'))
        .mockResolvedValue('third'),
      watch: (context: { publish: () => void }) => {
        publish = context.publish;
        return cleanup;
      },
    });
    const emitted = (event: string, payload: object) =>
      vi.waitFor(() =>
        expect(socket.emit).toHaveBeenCalledWith(event, expect.objectContaining(payload))
      );

    await handleSubscribeLiveQuery(socket, { subscriptionId: 'sub', method: 'todos.list' });
    await emitted('liveQueryData', { data: 'first' });
    publish();
    await emitted('liveQueryError', { error: 'fetch failed' });
    publish();
    await emitted('liveQueryData', { data: 'third' });

    expect(cleanup).not.toHaveBeenCalled();
  });

  test('logs structured error when runLiveMethod throws', async () => {
    const socket = createMockSocket('socket-method-err');
    const methodError = new Error('method failed');
    mockRunLiveMethod.mockRejectedValue(methodError);

    await handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-method',
      method: 'failingMethod',
      args: {},
    });

    expect(mockLogError).toHaveBeenCalledWith('[LiveQuery] Error in method', {
      method: 'failingMethod',
      subscriptionId: 'sub-method',
      error: methodError,
    });
    expect(socket.emit).toHaveBeenCalledWith('liveQueryError', {
      subscriptionId: 'sub-method',
      error: 'method failed',
    });
  });

  test('logs structured error with subscriptionId when unsubscribe cleanup throws', async () => {
    const socket = createMockSocket('socket-unsub-err');
    const cleanupError = new Error('cleanup failed');
    const cleanup = vi.fn().mockImplementation(() => {
      throw cleanupError;
    });
    const mockLiveData = {
      fetch: vi.fn().mockResolvedValue({ data: 'ok' }),
      watch: vi.fn().mockReturnValue(cleanup),
    };
    mockRunLiveMethod.mockResolvedValue(mockLiveData);

    await handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-unsub',
      method: 'someMethod',
    });

    handleUnsubscribeLiveQuery(socket, { subscriptionId: 'sub-unsub' });

    expect(cleanup).toHaveBeenCalled();
    expect(mockLogError).toHaveBeenCalledWith('[LiveQuery] Error in cleanup', {
      subscriptionId: 'sub-unsub',
      error: cleanupError,
    });
  });

  test('logs structured error with subscriptionId and socketId on disconnect cleanup error', async () => {
    const socket = createMockSocket('socket-disconnect-err');
    const cleanupError = new Error('disconnect cleanup boom');
    const cleanup = vi.fn().mockImplementation(() => {
      throw cleanupError;
    });
    const mockLiveData = {
      fetch: vi.fn().mockResolvedValue({ data: 'ok' }),
      watch: vi.fn().mockReturnValue(cleanup),
    };
    mockRunLiveMethod.mockResolvedValue(mockLiveData);

    await handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-disc',
      method: 'watchSomething',
    });

    handleLiveQueryDisconnect(socket);

    expect(cleanup).toHaveBeenCalled();
    expect(mockLogError).toHaveBeenCalledWith('[LiveQuery] Error in cleanup on disconnect', {
      socketId: 'socket-disconnect-err',
      subscriptionId: 'sub-disc',
      error: cleanupError,
    });
  });

  test('logs structured error when cleaning up existing subscription with same subscriptionId', async () => {
    const socket = createMockSocket('socket-dup-sub');
    const existingCleanupError = new Error('existing cleanup failed');
    const cleanup = vi.fn().mockImplementation(() => {
      throw existingCleanupError;
    });
    const mockLiveData = {
      fetch: vi.fn().mockResolvedValue({ data: 'ok' }),
      watch: vi.fn().mockReturnValue(cleanup),
    };
    mockRunLiveMethod.mockResolvedValue(mockLiveData);

    await handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-dup',
      method: 'methodA',
    });

    await handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-dup',
      method: 'methodB',
    });

    expect(cleanup).toHaveBeenCalled();
    expect(mockLogError).toHaveBeenCalledWith(
      '[LiveQuery] Error cleaning up existing subscription',
      {
        subscriptionId: 'sub-dup',
        error: existingCleanupError,
      }
    );
  });

  test('logs structured error when cleanup fails after disconnect during setup', async () => {
    const socket = createMockSocket('socket-disconnect-during-setup');
    const setupDisconnectError = new Error('disconnect during setup cleanup boom');
    const cleanup = vi.fn().mockImplementation(() => {
      throw setupDisconnectError;
    });

    mockRunLiveMethod.mockResolvedValue({
      fetch: vi.fn().mockResolvedValue({ data: 'ok' }),
      watch: vi.fn().mockImplementation(() => {
        handleLiveQueryDisconnect(socket);
        return cleanup;
      }),
    });

    await handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-setup-disc',
      method: 'slowSetupMethod',
    });

    expect(cleanup).toHaveBeenCalled();
    expect(mockLogError).toHaveBeenCalledWith(
      '[LiveQuery] Error cleaning up after disconnect during setup',
      {
        subscriptionId: 'sub-setup-disc',
        error: setupDisconnectError,
      }
    );
  });

  test('skips runLiveMethod and watch when unsubscribed during authenticate', async () => {
    const socket = createMockSocket('socket-unsub-auth');
    let resolveAuth!: (val: { session: null; user: null; roles: never[] }) => void;
    mockAuthenticate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAuth = resolve;
        })
    );
    const watch = vi.fn();
    mockRunLiveMethod.mockResolvedValue({ fetch: vi.fn(), watch });

    const subscribePromise = handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-auth-abort',
      method: 'todos.list',
    });
    await vi.waitFor(() => expect(resolveAuth).toBeDefined());

    handleUnsubscribeLiveQuery(socket, { subscriptionId: 'sub-auth-abort' });
    resolveAuth({ session: null, user: null, roles: [] });
    await subscribePromise;

    expect(mockRunLiveMethod).not.toHaveBeenCalled();
    expect(watch).not.toHaveBeenCalled();
    expect(socket.emit).not.toHaveBeenCalled();
  });

  test('skips watch and fetch when disconnected during runLiveMethod', async () => {
    const socket = createMockSocket('socket-disc-method');
    let resolveMethod!: (val: unknown) => void;
    mockRunLiveMethod.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMethod = resolve;
        })
    );
    const watch = vi.fn();
    const fetch = vi.fn();

    const subscribePromise = handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-method-abort',
      method: 'todos.list',
    });
    await vi.waitFor(() => expect(resolveMethod).toBeDefined());

    handleLiveQueryDisconnect(socket);
    resolveMethod({ fetch, watch });
    await subscribePromise;

    expect(watch).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(socket.emit).not.toHaveBeenCalled();
  });

  test('marks subscription aborted in catch so synchronous publish before watch throw emits no stale data', async () => {
    const socket = createMockSocket('socket-sync-publish-throw');
    const fetch = vi.fn().mockResolvedValue([{ secret: 'stale' }]);
    let resolveReauth!: (val: { session: null; user: null; roles: never[] }) => void;

    mockAuthenticate
      .mockResolvedValueOnce({ session: null, user: null, roles: [] })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveReauth = resolve;
          })
      );

    mockRunLiveMethod.mockResolvedValue({
      fetch,
      watch: ({ publish }: { publish: () => void }) => {
        publish();
        throw new Error('watch setup failed');
      },
    });

    await handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-sync-throw',
      method: 'todos.list',
    });

    expect(socket.emit).toHaveBeenCalledTimes(1);
    expect(socket.emit).toHaveBeenCalledWith('liveQueryError', {
      subscriptionId: 'sub-sync-throw',
      error: 'watch setup failed',
    });

    resolveReauth?.({ session: null, user: null, roles: [] });
    await new Promise((r) => setTimeout(r, 0));

    expect(fetch).not.toHaveBeenCalled();
    expect(socket.emit).not.toHaveBeenCalledWith('liveQueryData', expect.anything());
  });

  test('stops publishing after the subscriber loses access', async () => {
    const socket = createMockSocket('socket-revoked');
    const cleanup = vi.fn();
    const fetch = vi.fn().mockResolvedValue([{ secret: 'private' }]);
    let publish: (() => void) | undefined;
    const authenticated = {
      session: { authToken: 'token', expiresAt: new Date(Date.now() + 60_000) },
      user: { id: 'user-1', roles: ['reader'] },
      roles: ['reader'],
    };
    mockAuthenticate.mockResolvedValue(authenticated);
    mockRunLiveMethod.mockResolvedValue({
      fetch,
      watch: ({ publish: callback }: { publish: () => void }) => {
        publish = callback;
        return cleanup;
      },
    });

    await handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-revoked',
      method: 'secrets.list',
      authToken: 'token',
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    mockAuthenticate.mockResolvedValue({
      ...authenticated,
      user: null,
      roles: [],
    });
    publish?.();
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(socket.emit).toHaveBeenCalledWith('liveQueryError', {
      subscriptionId: 'sub-revoked',
      error: 'Access revoked',
    });
  });

  test('reports revocation even if watcher cleanup throws', async () => {
    const socket = createMockSocket('socket-cleanup-error');
    const cleanupError = new Error('cleanup failed');
    const cleanup = vi.fn(() => {
      throw cleanupError;
    });
    let publish: (() => void) | undefined;
    const authenticated = {
      session: { authToken: 'token', expiresAt: new Date(Date.now() + 60_000) },
      user: { id: 'user-1', roles: [] },
      roles: [],
    };
    mockAuthenticate.mockResolvedValue(authenticated);
    mockRunLiveMethod.mockResolvedValue({
      fetch: vi.fn().mockResolvedValue([]),
      watch: ({ publish: callback }: { publish: () => void }) => {
        publish = callback;
        return cleanup;
      },
    });
    await handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-cleanup-error',
      method: 'secrets.list',
      authToken: 'token',
    });
    await vi.waitFor(() =>
      expect(socket.emit).toHaveBeenCalledWith('liveQueryData', expect.anything())
    );
    mockAuthenticate.mockResolvedValue({ ...authenticated, user: null, roles: [] });
    publish?.();
    await vi.waitFor(() =>
      expect(socket.emit).toHaveBeenCalledWith('liveQueryError', {
        subscriptionId: 'sub-cleanup-error',
        error: 'Access revoked',
      })
    );
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(mockLogError).toHaveBeenCalledWith(
      '[LiveQuery] Error cleaning up revoked subscription',
      {
        subscriptionId: 'sub-cleanup-error',
        error: cleanupError,
      }
    );
  });

  test('aborts in-flight fetch and pending publishes on unsubscribe even when cleanup exists', async () => {
    const socket = createMockSocket('socket-abort-on-unsub');
    const cleanup = vi.fn();
    let resolveFetch!: (val: unknown) => void;
    const fetch = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        })
    );
    let publish!: () => void;
    mockRunLiveMethod.mockResolvedValue({
      fetch,
      watch: ({ publish: cb }: { publish: () => void }) => {
        publish = cb;
        return cleanup;
      },
    });

    await handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-in-flight',
      method: 'todos.list',
    });

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    // Trigger a pending publish while the first fetch is still in flight, then unsubscribe.
    publish();
    handleUnsubscribeLiveQuery(socket, { subscriptionId: 'sub-in-flight' });
    expect(cleanup).toHaveBeenCalledTimes(1);

    resolveFetch([{ id: 1 }]);
    await new Promise((r) => setTimeout(r, 0));

    expect(socket.emit).not.toHaveBeenCalledWith('liveQueryData', expect.anything());
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('aborts replaced subscription in-flight fetch when re-subscribing with same subscriptionId', async () => {
    const socket = createMockSocket('socket-replace-abort');
    const oldCleanup = vi.fn();
    const newCleanup = vi.fn();
    let resolveOldFetch!: (val: unknown) => void;
    const oldFetch = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveOldFetch = resolve;
        })
    );
    const newFetch = vi.fn().mockResolvedValue([{ source: 'new' }]);

    mockRunLiveMethod
      .mockResolvedValueOnce({
        fetch: oldFetch,
        watch: () => oldCleanup,
      })
      .mockResolvedValueOnce({
        fetch: newFetch,
        watch: () => newCleanup,
      });

    await handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-same',
      method: 'oldMethod',
    });
    await vi.waitFor(() => expect(oldFetch).toHaveBeenCalledTimes(1));

    await handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-same',
      method: 'newMethod',
    });
    expect(oldCleanup).toHaveBeenCalledTimes(1);

    await vi.waitFor(() =>
      expect(socket.emit).toHaveBeenCalledWith('liveQueryData', {
        subscriptionId: 'sub-same',
        data: [{ source: 'new' }],
        typeMap: {},
      })
    );

    resolveOldFetch([{ source: 'stale' }]);
    await new Promise((r) => setTimeout(r, 0));

    expect(socket.emit).toHaveBeenCalledTimes(1);
  });

  test('does not re-run cleanup or fetch if unsubscribed while re-authenticating', async () => {
    const socket = createMockSocket('socket-auth-race');
    const cleanup = vi.fn();
    const fetch = vi.fn().mockResolvedValue([]);
    let resolveSecondAuth!: (val: unknown) => void;
    const initialAuth = {
      session: { authToken: 'token', expiresAt: new Date(Date.now() + 60_000) },
      user: { id: 'user-1', roles: [] },
      roles: [],
    };
    mockAuthenticate.mockResolvedValueOnce(initialAuth).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSecondAuth = resolve;
        })
    );
    mockRunLiveMethod.mockResolvedValue({
      fetch,
      watch: () => cleanup,
    });

    await handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-auth-race',
      method: 'secrets.list',
      authToken: 'token',
    });

    await vi.waitFor(() => expect(mockAuthenticate).toHaveBeenCalledTimes(2));

    handleUnsubscribeLiveQuery(socket, { subscriptionId: 'sub-auth-race' });
    resolveSecondAuth({ ...initialAuth, user: null });
    await new Promise((r) => setTimeout(r, 0));

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(socket.emit).not.toHaveBeenCalled();
  });

  test('stale setup failure does not delete or emit error for newer subscription sharing subscriptionId', async () => {
    const socket = createMockSocket('socket-stale-catch');
    const newCleanup = vi.fn();
    let rejectOldSetup!: (err: Error) => void;

    mockRunLiveMethod
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectOldSetup = reject;
          })
      )
      .mockResolvedValueOnce({
        fetch: vi.fn().mockResolvedValue({ ok: true }),
        watch: () => newCleanup,
      });

    const firstSubscribe = handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-shared',
      method: 'slowFailingMethod',
    });
    await vi.waitFor(() => expect(rejectOldSetup).toBeDefined());

    await handleSubscribeLiveQuery(socket, {
      subscriptionId: 'sub-shared',
      method: 'healthyMethod',
    });

    rejectOldSetup(new Error('old setup failed'));
    await firstSubscribe;

    expect(socket.emit).not.toHaveBeenCalledWith(
      'liveQueryError',
      expect.objectContaining({ subscriptionId: 'sub-shared' })
    );

    handleUnsubscribeLiveQuery(socket, { subscriptionId: 'sub-shared' });
    expect(newCleanup).toHaveBeenCalledTimes(1);
  });
});
