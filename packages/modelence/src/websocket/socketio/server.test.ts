import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { Server } from 'http';
import type { Socket } from 'socket.io';
import type { Session, UserInfo } from '@/auth/types';
import { ServerChannel as ServerChannelClass } from '../serverChannel';
import { setSecurityConfig } from '@/app/securityConfig';

const mockCreateIndex = vi.fn();
const mockDropIndex = vi.fn();
const mockCollection = {
  createIndex: mockCreateIndex,
  dropIndex: mockDropIndex,
};
const mockCollectionFn = vi.fn(() => mockCollection);
const mockDb = {
  collection: mockCollectionFn,
};
const mockMongoClient = {
  db: vi.fn(() => mockDb),
};

const mockGetClient = vi.fn();
vi.doMock('@/db/client', () => ({
  getClient: mockGetClient,
}));

const mockCreateAdapter = vi.fn(() => 'adapter');
vi.doMock('@socket.io/mongo-adapter', () => ({
  createAdapter: mockCreateAdapter,
}));

const mockAuthenticate = vi.fn();
vi.doMock('@/auth', () => ({
  authenticate: mockAuthenticate,
}));

const mockRunLiveMethod = vi.fn();
vi.doMock('@/methods', () => ({
  runLiveMethod: mockRunLiveMethod,
}));

const mockGetConfig = vi.fn();
vi.doMock('@/config/server', () => ({
  getConfig: mockGetConfig,
}));

const eventHandlers: Record<string, ((...args: unknown[]) => void) | undefined> = {};
const socketMiddlewares: Array<(socket: Socket, next: () => void) => void> = [];
const toEmit = vi.fn();
const remoteSocket = {
  data: {
    user: { id: '1' },
    session: { authToken: 'token', expiresAt: new Date(Date.now() + 60_000) },
    roles: [],
  },
  emit: vi.fn(),
  leave: vi.fn(),
};
const fetchSockets = vi.fn().mockResolvedValue([remoteSocket]);
const mockIn = vi.fn(() => ({ fetchSockets }));
const mockTo = vi.fn(() => ({
  emit: toEmit,
}));
const serverInstance = {
  on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
    eventHandlers[event] = handler;
  }),
  use: vi.fn((handler: (socket: Socket, next: () => void) => void) => {
    socketMiddlewares.push(handler);
  }),
  to: mockTo,
  local: { in: mockIn },
  sockets: { sockets: new Map<string, unknown>() },
  serverSideEmit: vi.fn(),
};

const MockSocketServer = vi.fn(
  (_httpServer: Server, _opts?: Record<string, unknown>) => serverInstance
);
vi.doMock('socket.io', () => ({
  Server: MockSocketServer,
}));

const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

const serverModule = await import('./server');
const websocketProvider = serverModule.default;

describe('websocket/socketio/server', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setSecurityConfig({ trustedProxies: [], clientIpHeader: undefined });
    vi.stubEnv('MODELENCE_TRUSTED_PROXIES', undefined);
    Object.keys(eventHandlers).forEach((key) => delete eventHandlers[key]);
    socketMiddlewares.length = 0;
    mockGetConfig.mockReturnValue(false);
    mockGetClient.mockReturnValue(mockMongoClient);
    mockCreateIndex.mockResolvedValue(undefined as never);
    mockAuthenticate.mockResolvedValue({
      user: { id: '1' },
      session: { authToken: 'token', expiresAt: new Date(Date.now() + 60_000) },
      roles: [],
    } as never);
    mockRunLiveMethod.mockResolvedValue({ fetch: async () => [], watch: () => undefined });
    fetchSockets.mockResolvedValue([remoteSocket]);
    remoteSocket.data = {
      user: { id: '1' },
      session: { authToken: 'token', expiresAt: new Date(Date.now() + 60_000) },
      roles: [],
    };
  });

  afterEach(() => vi.unstubAllEnvs());

  afterAll(() => {
    consoleLog.mockRestore();
    consoleError.mockRestore();
  });

  function buildSocket() {
    const socketEvents: Record<string, (...args: unknown[]) => void> = {};
    const socket = {
      id: 'socket-1',
      data: {
        user: { id: '1' },
        session: { authToken: 'token', expiresAt: new Date(Date.now() + 60_000) },
        roles: [],
      },
      handshake: {
        auth: { token: 'token' },
        address: '192.0.2.1',
        headers: { 'user-agent': 'test-client' },
      },
      request: { headers: {}, socket: { remoteAddress: '192.0.2.1' } },
      join: vi.fn(),
      leave: vi.fn(),
      emit: vi.fn(),
      on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        socketEvents[event] = handler;
      }),
    };
    return { socket: socket as unknown as Socket, socketEvents };
  }

  test('init configures socket server, middleware, and channel handlers', async () => {
    mockGetConfig.mockReturnValue(true);
    const accessSpy = vi.fn(
      async (_props: { user: UserInfo | null; session: Session | null; roles: string[] }) => true
    );
    await websocketProvider.init({
      httpServer: {} as Server,
      channels: [new ServerChannelClass('chat', accessSpy)],
    });

    expect((mockCollectionFn as Mock).mock.calls[0]?.[0]).toBe('_modelenceSocketio');
    expect(mockCreateIndex).toHaveBeenCalledWith(
      { createdAt: 1 },
      { expireAfterSeconds: 60, background: true }
    );
    expect((mockCreateAdapter as Mock).mock.calls[0]?.[0]).toBe(mockCollection);

    // Auth middleware should attach authenticated user data
    const middleware = socketMiddlewares[0];
    expect(middleware).toBeDefined();
    const next = vi.fn();
    const authSocket = {
      handshake: { auth: { token: 'abc' } },
      request: { headers: {}, socket: { remoteAddress: '192.0.2.1' } },
      data: null,
    } as unknown as Socket;
    await middleware?.(authSocket, next);
    expect(mockAuthenticate).toHaveBeenCalledWith('abc', { persistNewSession: false });
    expect(authSocket.data).toEqual(expect.objectContaining({ user: { id: '1' } }));
    expect(next).toHaveBeenCalled();

    // Simulate connection lifecycle
    const connectionHandler = eventHandlers.connection;
    expect(connectionHandler).toBeDefined();
    const { socket, socketEvents } = buildSocket();
    connectionHandler?.(socket);

    const joinHandler = socketEvents.joinChannel;
    expect(joinHandler).toBeDefined();
    await joinHandler?.('chat:room1');
    expect(accessSpy).toHaveBeenCalledWith(expect.objectContaining({ user: { id: '1' } }));
    expect(socket.join).toHaveBeenCalledWith('chat:room1');
    expect(socket.emit).toHaveBeenCalledWith('joinedChannel', 'chat:room1');

    const leaveHandler = socketEvents.leaveChannel;
    expect(leaveHandler).toBeDefined();
    leaveHandler?.('chat:room1');
    expect(socket.leave).toHaveBeenCalledWith('chat:room1');
    expect(socket.emit).toHaveBeenCalledWith('leftChannel', 'chat:room1');
  });

  test('auth middleware rejects connection when authenticate throws an error', async () => {
    await websocketProvider.init({
      httpServer: {} as Server,
      channels: [],
    });

    const middleware = socketMiddlewares[0];
    expect(middleware).toBeDefined();

    const authError = new Error('Authentication failed');
    mockAuthenticate.mockRejectedValueOnce(authError);

    const next = vi.fn();
    const authSocket = {
      handshake: { auth: { token: 'invalid' } },
      request: { headers: {}, socket: { remoteAddress: '192.0.2.1' } },
      data: null,
    } as unknown as Socket;

    await middleware?.(authSocket, next);

    expect(mockAuthenticate).toHaveBeenCalledWith('invalid', { persistNewSession: false });
    expect(authSocket.data).toBeNull();
    expect(next).toHaveBeenCalledWith(authError);
  });

  test.each([
    {
      peer: '10.0.0.5',
      headers: { 'x-forwarded-for': '203.0.113.99, 198.51.100.1, 10.0.0.6' },
      expected: '198.51.100.1',
    },
    { peer: '192.0.2.5', headers: { 'x-forwarded-for': '203.0.113.99' }, expected: '192.0.2.5' },
    {
      peer: '10.0.0.5',
      headers: { 'cf-connecting-ip': '::ffff:198.51.100.2' },
      expected: '198.51.100.2',
    },
    { peer: '192.0.2.5', headers: { 'cf-connecting-ip': '198.51.100.2' }, expected: '192.0.2.5' },
    // MODELENCE_TRUSTED_PROXIES adds to security.trustedProxies.
    {
      peer: '192.0.2.9',
      headers: { 'x-forwarded-for': '198.51.100.3' },
      env: '192.0.2.0/24',
      expected: '198.51.100.3',
    },
  ])(
    'uses $expected as the live-query IP from the Socket.IO upgrade request',
    async ({ peer, headers, env, expected }) => {
      setSecurityConfig({
        trustedProxies: 'loopback, 10.0.0.0/8',
        clientIpHeader: 'cf-connecting-ip',
      });
      vi.stubEnv('MODELENCE_TRUSTED_PROXIES', env);
      await websocketProvider.init({ httpServer: {} as Server, channels: [] });
      const { socket, socketEvents } = buildSocket();
      Object.assign(socket, {
        request: { headers, socket: { remoteAddress: peer } },
      });
      await socketMiddlewares[0](socket, vi.fn());
      eventHandlers.connection?.(socket);
      try {
        await socketEvents.subscribeLiveQuery({
          subscriptionId: 'subscription-1',
          method: 'test',
          authToken: 'subscription-token',
          ip: '203.0.113.42',
        });
        expect(mockAuthenticate.mock.calls).toEqual([
          ['token', { persistNewSession: false }],
          ['subscription-token', { persistNewSession: false }],
          ['subscription-token', { persistNewSession: false }],
        ]);
        expect(mockRunLiveMethod).toHaveBeenCalledWith(
          'test',
          {},
          expect.objectContaining({ connectionInfo: { ip: expected, userAgent: 'test-client' } })
        );
      } finally {
        socketEvents.disconnect();
      }
    }
  );

  test('init skips mongo adapter when multiInstance is disabled', async () => {
    await websocketProvider.init({
      httpServer: {} as Server,
      channels: [new ServerChannelClass('chat')],
    });

    expect(mockCollectionFn).not.toHaveBeenCalled();
    expect(mockCreateIndex).not.toHaveBeenCalled();
    expect(mockCreateAdapter).not.toHaveBeenCalled();
  });

  test('init drops and recreates index on IndexOptionsConflict error', async () => {
    mockGetConfig.mockReturnValue(true);
    const conflictError = Object.assign(new Error('IndexOptionsConflict'), { code: 85 });
    mockCreateIndex.mockRejectedValueOnce(conflictError as never);
    mockDropIndex.mockResolvedValue(undefined as never);
    mockCreateIndex.mockResolvedValueOnce(undefined as never);

    await websocketProvider.init({
      httpServer: {} as Server,
      channels: [],
    });

    expect(mockDropIndex).toHaveBeenCalledWith('createdAt_1');
    expect(mockCreateIndex).toHaveBeenCalledTimes(2);
  });

  describe('revalidateUser', () => {
    const close = vi.fn();

    beforeEach(() => {
      serverInstance.sockets.sockets = new Map([
        [
          'socket-1',
          {
            data: { user: { id: 'alice' }, session: { authToken: 'revoked' } },
            conn: { close },
          },
        ],
      ]);
      mockAuthenticate.mockResolvedValue({ user: null });
    });

    afterEach(() => serverInstance.sockets.sockets.clear());

    test('tells the other instances, without sending them a token', async () => {
      mockGetConfig.mockReturnValue(true);
      await websocketProvider.init({ httpServer: {} as Server, channels: [] });

      await websocketProvider.revalidateUser?.('alice');

      expect(serverInstance.serverSideEmit).toHaveBeenCalledWith(
        'modelence:revalidateUser',
        'alice'
      );
      expect(close).toHaveBeenCalledWith(true);
    });

    test('closes connections when another instance says so', async () => {
      mockGetConfig.mockReturnValue(true);
      await websocketProvider.init({ httpServer: {} as Server, channels: [] });

      eventHandlers['modelence:revalidateUser']?.('alice');

      await vi.waitFor(() => expect(close).toHaveBeenCalledWith(true));
      // Passing it on would make the instances notify each other forever.
      expect(serverInstance.serverSideEmit).not.toHaveBeenCalled();
    });

    test('stays local with a single instance', async () => {
      await websocketProvider.init({ httpServer: {} as Server, channels: [] });

      await websocketProvider.revalidateUser?.('alice');

      expect(serverInstance.serverSideEmit).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledWith(true);
    });
  });

  test('broadcast emits messages to connected sockets when initialized', async () => {
    mockGetClient.mockReturnValue(null);
    await websocketProvider.init({
      httpServer: {} as Server,
      channels: [new ServerChannelClass('chat')],
    });

    websocketProvider.broadcast({
      category: 'chat',
      id: 'room',
      data: { text: 'hello' },
    });

    expect((mockTo as Mock).mock.calls[0]?.[0]).toBe('chat:room');
    expect(toEmit).toHaveBeenCalledWith('chat', { text: 'hello' });
  });

  test('does not broadcast to a recipient whose access was revoked', async () => {
    const canAccess = vi.fn().mockResolvedValue(false);
    await websocketProvider.init({
      httpServer: {} as Server,
      channels: [new ServerChannelClass('private', canAccess)],
    });

    websocketProvider.broadcast({ category: 'private', id: 'room', data: { secret: 'x' } });

    await vi.waitFor(() => expect(remoteSocket.leave).toHaveBeenCalledWith('private:room'));
    expect(remoteSocket.emit).not.toHaveBeenCalledWith('private', { secret: 'x' });
    expect(remoteSocket.emit).toHaveBeenCalledWith('leftChannel', 'private:room');
    expect(canAccess).toHaveBeenCalled();
  });

  test('broadcasts to a recipient who still has access', async () => {
    const canAccess = vi.fn().mockResolvedValue(true);
    await websocketProvider.init({
      httpServer: {} as Server,
      channels: [new ServerChannelClass('private', canAccess)],
    });

    websocketProvider.broadcast({ category: 'private', id: 'room', data: { secret: 'x' } });

    await vi.waitFor(() =>
      expect(remoteSocket.emit).toHaveBeenCalledWith('private', { secret: 'x' })
    );
    expect(remoteSocket.leave).not.toHaveBeenCalled();
  });

  describe('per-user channels', () => {
    type AccessProps = Parameters<NonNullable<ServerChannelClass['canAccessChannel']>>[0];
    const ownChannelOnly = vi.fn(
      async ({ user, channel }: AccessProps) => user !== null && channel?.id === user.id
    );

    async function connect(channels = [new ServerChannelClass('notifications', ownChannelOnly)]) {
      await websocketProvider.init({ httpServer: {} as Server, channels });
      const { socket, socketEvents } = buildSocket();
      eventHandlers.connection?.(socket);
      return { socket, socketEvents };
    }

    test('lets a user join only their own channel', async () => {
      const { socket, socketEvents } = await connect();

      await socketEvents.joinChannel('notifications:2');
      expect(socket.join).not.toHaveBeenCalled();
      expect(socket.emit).toHaveBeenCalledWith('joinError', {
        channel: 'notifications:2',
        error: 'Access denied',
      });

      await socketEvents.joinChannel('notifications:1');
      expect(socket.join).toHaveBeenCalledWith('notifications:1');
    });

    test('passes the whole id to the guard when it contains colons', async () => {
      const { socket, socketEvents } = await connect();

      await socketEvents.joinChannel('notifications:1:2');

      expect(ownChannelOnly).toHaveBeenCalledWith(
        expect.objectContaining({ channel: { category: 'notifications', id: '1:2' } })
      );
      expect(socket.join).not.toHaveBeenCalled();
    });

    test.each(['notifications', 'notifications:'])(
      'passes an empty id to the guard when the channel name has none: %s',
      async (channelName) => {
        const { socket, socketEvents } = await connect();

        await socketEvents.joinChannel(channelName);

        expect(ownChannelOnly).toHaveBeenCalledWith(
          expect.objectContaining({ channel: { category: 'notifications', id: '' } })
        );
        expect(socket.join).not.toHaveBeenCalled();
      }
    );

    test.each(['public', 'public:'])(
      'lets anyone join a public channel without an id: %s',
      async (channelName) => {
        const { socket, socketEvents } = await connect([new ServerChannelClass('public')]);

        await socketEvents.joinChannel(channelName);

        expect(socket.join).toHaveBeenCalledWith(channelName);
      }
    );

    test('rechecks the channel id before delivering a broadcast', async () => {
      await connect();

      websocketProvider.broadcast({ category: 'notifications', id: '2', data: 'secret' });
      await vi.waitFor(() => expect(remoteSocket.leave).toHaveBeenCalledWith('notifications:2'));
      expect(remoteSocket.emit).not.toHaveBeenCalledWith('notifications', 'secret');

      websocketProvider.broadcast({ category: 'notifications', id: '1', data: 'mine' });
      await vi.waitFor(() =>
        expect(remoteSocket.emit).toHaveBeenCalledWith('notifications', 'mine')
      );
    });

    test('gives the guard a string id when broadcasting to an ObjectId', async () => {
      await connect();
      const objectId = { toString: () => '1' } as unknown as string;

      websocketProvider.broadcast({ category: 'notifications', id: objectId, data: 'mine' });

      await vi.waitFor(() =>
        expect(remoteSocket.emit).toHaveBeenCalledWith('notifications', 'mine')
      );
    });
  });

  test('asks peer instances to check their own sockets without fetching remote session data', async () => {
    mockGetConfig.mockReturnValue(true);
    const canAccess = vi.fn().mockResolvedValue(true);
    await websocketProvider.init({
      httpServer: {} as Server,
      channels: [new ServerChannelClass('private', canAccess)],
    });

    websocketProvider.broadcast({ category: 'private', id: 'room', data: { secret: 'x' } });

    expect(serverInstance.serverSideEmit).toHaveBeenCalledWith('_modelenceSecureBroadcast', {
      category: 'private',
      id: 'room',
      data: { secret: 'x' },
    });
    await vi.waitFor(() => expect(mockIn).toHaveBeenCalledWith('private:room'));
  });

  test('does not forward protected broadcasts without a MongoDB adapter', async () => {
    mockGetConfig.mockReturnValue(true);
    mockGetClient.mockReturnValue(null);
    await websocketProvider.init({
      httpServer: {} as Server,
      channels: [new ServerChannelClass('private', vi.fn().mockResolvedValue(true))],
    });

    websocketProvider.broadcast({ category: 'private', id: 'room', data: 1 });

    expect(serverInstance.serverSideEmit).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(remoteSocket.emit).toHaveBeenCalledWith('private', 1));
  });

  test('keeps a recipient in the room after a transient auth error', async () => {
    await websocketProvider.init({
      httpServer: {} as Server,
      channels: [new ServerChannelClass('private', vi.fn().mockResolvedValue(true))],
    });
    mockAuthenticate.mockRejectedValueOnce(new Error('database unavailable'));

    websocketProvider.broadcast({ category: 'private', id: 'room', data: 1 });

    await vi.waitFor(() => expect(mockAuthenticate).toHaveBeenCalled());
    expect(remoteSocket.leave).not.toHaveBeenCalled();
    expect(remoteSocket.emit).not.toHaveBeenCalledWith('private', 1);
  });

  test('reports a transient auth error when joining a protected channel', async () => {
    await websocketProvider.init({
      httpServer: {} as Server,
      channels: [new ServerChannelClass('private', vi.fn().mockResolvedValue(true))],
    });
    const { socket, socketEvents } = buildSocket();
    eventHandlers.connection?.(socket);
    mockAuthenticate.mockRejectedValueOnce(new Error('database unavailable'));

    await socketEvents.joinChannel('private:room');

    expect(socket.join).not.toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith('joinError', {
      channel: 'private:room',
      error: 'Unable to join channel',
    });
  });

  test('accepts a newly granted role without reconnecting the socket', async () => {
    const canAccess = vi.fn(async (auth: { user: { roles?: string[] } | null }) =>
      Boolean(auth.user?.roles?.includes('admin'))
    );
    await websocketProvider.init({
      httpServer: {} as Server,
      channels: [new ServerChannelClass('private', canAccess)],
    });
    const { socket, socketEvents } = buildSocket();
    eventHandlers.connection?.(socket);
    mockAuthenticate.mockResolvedValue({
      user: { id: '1', roles: ['admin'] },
      session: { authToken: 'token', expiresAt: new Date(Date.now() + 60_000) },
      roles: ['admin'],
    });

    await socketEvents.joinChannel('private:room');
    websocketProvider.broadcast({ category: 'private', id: 'room', data: 1 });

    expect(socket.join).toHaveBeenCalledWith('private:room');
    await vi.waitFor(() => expect(remoteSocket.emit).toHaveBeenCalledWith('private', 1));
    expect(remoteSocket.leave).not.toHaveBeenCalled();
  });

  describe('when an anonymous socket gains a user on the same token', () => {
    const anonymousAuth = {
      user: null,
      session: { authToken: 'token', expiresAt: new Date(Date.now() + 60_000) },
      roles: [],
    };
    const authFor = (id: string) => ({ ...anonymousAuth, user: { id } });
    const signedInOnly = vi.fn(async ({ user }: { user: UserInfo | null }) => Boolean(user));

    async function connectAnonymously() {
      await websocketProvider.init({
        httpServer: {} as Server,
        channels: [new ServerChannelClass('private', signedInOnly)],
      });
      const { socket, socketEvents } = buildSocket();
      socket.data = anonymousAuth;
      eventHandlers.connection?.(socket);
      return { socket, socketEvents };
    }

    test('lets it join a protected channel', async () => {
      const { socket, socketEvents } = await connectAnonymously();
      mockAuthenticate.mockResolvedValue(authFor('1'));

      await socketEvents.joinChannel('private:room');

      expect(socket.join).toHaveBeenCalledWith('private:room');
    });

    test.each([
      ['switches to another user', authFor('2')],
      ['loses the user', anonymousAuth],
    ])('rejects a join after the token %s', async (_name, laterAuth) => {
      const { socket, socketEvents } = await connectAnonymously();
      mockAuthenticate.mockResolvedValueOnce(authFor('1'));
      await socketEvents.joinChannel('private:room');
      (socket.join as Mock).mockClear();
      // Only the identity check can reject the join here.
      signedInOnly.mockResolvedValueOnce(true);
      mockAuthenticate.mockResolvedValue(laterAuth);

      await socketEvents.joinChannel('private:other');

      expect(socket.join).not.toHaveBeenCalled();
      expect(socket.emit).toHaveBeenCalledWith('joinError', {
        channel: 'private:other',
        error: 'Access denied',
      });
      signedInOnly.mockReset();
      signedInOnly.mockImplementation(async ({ user }) => Boolean(user));
    });

    test('keeps delivering broadcasts until the token switches to another user', async () => {
      await connectAnonymously();
      Object.assign(remoteSocket, { data: anonymousAuth });
      mockAuthenticate.mockResolvedValue(authFor('1'));

      websocketProvider.broadcast({ category: 'private', id: 'room', data: 1 });
      await vi.waitFor(() => expect(remoteSocket.emit).toHaveBeenCalledWith('private', 1));
      expect(remoteSocket.leave).not.toHaveBeenCalled();

      mockAuthenticate.mockResolvedValue(authFor('2'));
      websocketProvider.broadcast({ category: 'private', id: 'room', data: 2 });

      await vi.waitFor(() => expect(remoteSocket.leave).toHaveBeenCalledWith('private:room'));
      expect(remoteSocket.emit).not.toHaveBeenCalledWith('private', 2);
    });
  });

  test('delivers consecutive protected broadcasts in order', async () => {
    await websocketProvider.init({
      httpServer: {} as Server,
      channels: [new ServerChannelClass('private', vi.fn().mockResolvedValue(true))],
    });
    let releaseFirst: ((value: unknown) => void) | undefined;
    mockAuthenticate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFirst = resolve;
        })
    );

    websocketProvider.broadcast({ category: 'private', id: 'room', data: 1 });
    websocketProvider.broadcast({ category: 'private', id: 'room', data: 2 });
    await vi.waitFor(() => expect(releaseFirst).toBeDefined());
    expect(mockAuthenticate).toHaveBeenCalledTimes(1);
    releaseFirst?.({
      user: { id: '1' },
      session: { authToken: 'token', expiresAt: new Date(Date.now() + 60_000) },
      roles: [],
    });

    await vi.waitFor(() => expect(remoteSocket.emit).toHaveBeenCalledTimes(2));
    expect(remoteSocket.emit.mock.calls).toEqual([
      ['private', 1],
      ['private', 2],
    ]);
  });

  describe('handshake origin enforcement', () => {
    function getAllowRequest() {
      const opts = MockSocketServer.mock.calls[0]?.[1] as
        | {
            cors?: unknown;
            allowRequest?: (
              req: { headers: Record<string, string | undefined> },
              cb: (err: string | null | undefined, ok: boolean) => void
            ) => void;
          }
        | undefined;
      expect(opts?.cors).toBeUndefined();
      expect(opts?.allowRequest).toBeTypeOf('function');
      return opts!.allowRequest!;
    }

    function checkOrigin(
      allowRequest: ReturnType<typeof getAllowRequest>,
      headers: Record<string, string | undefined>
    ) {
      return new Promise<{ err: string | null | undefined; ok: boolean }>((resolve) => {
        allowRequest({ headers }, (err, ok) => resolve({ err, ok }));
      });
    }

    test('allows same-host, allowedOrigins, site URL, and headerless native clients while rejecting foreign browser origins', async () => {
      setSecurityConfig({ allowedOrigins: ['https://expo.example.com'] });
      mockGetConfig.mockImplementation((key: string) =>
        key === '_system.site.url' ? 'https://site.example.com/app' : false
      );

      await websocketProvider.init({ httpServer: {} as Server, channels: [] });
      const allowRequest = getAllowRequest();

      // Unlisted foreign origin -> blocked
      await expect(
        checkOrigin(allowRequest, { origin: 'https://evil.example', host: 'api.example.com' })
      ).resolves.toEqual({ err: 'Origin not allowed', ok: false });

      // Sandboxed iframe null origin -> blocked
      await expect(
        checkOrigin(allowRequest, { origin: 'null', host: 'api.example.com' })
      ).resolves.toEqual({ err: 'Origin not allowed', ok: false });

      // Cross-site Fetch Metadata without trusted origin -> blocked
      await expect(
        checkOrigin(allowRequest, {
          'sec-fetch-site': 'cross-site',
          origin: 'https://evil.example',
          host: 'api.example.com',
        })
      ).resolves.toEqual({ err: 'Origin not allowed', ok: false });

      // Listed in security.allowedOrigins -> allowed
      await expect(
        checkOrigin(allowRequest, {
          'sec-fetch-site': 'cross-site',
          origin: 'https://expo.example.com',
          host: 'api.example.com',
        })
      ).resolves.toEqual({ err: null, ok: true });

      // Matches _system.site.url -> allowed
      await expect(
        checkOrigin(allowRequest, {
          origin: 'https://site.example.com',
          host: 'internal:3000',
        })
      ).resolves.toEqual({ err: null, ok: true });

      // Matches own Host header -> allowed
      await expect(
        checkOrigin(allowRequest, {
          origin: 'https://api.example.com',
          host: 'api.example.com',
        })
      ).resolves.toEqual({ err: null, ok: true });

      // Fetch Metadata same-origin -> allowed
      await expect(
        checkOrigin(allowRequest, {
          'sec-fetch-site': 'same-origin',
          origin: 'https://api.example.com',
          host: 'internal:3000',
        })
      ).resolves.toEqual({ err: null, ok: true });

      // Native / Node client without Origin or Sec-Fetch-Site -> allowed
      await expect(checkOrigin(allowRequest, { host: 'api.example.com' })).resolves.toEqual({
        err: null,
        ok: true,
      });
    });
  });
});
