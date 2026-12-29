import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createServer, type Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import type { Socket as ClientSocket } from 'socket.io-client';
import { ServerChannel } from '../serverChannel';

/*
  Runs the real Socket.IO server, the default client and the live query handlers.
  Only the session lookup is replaced, so that it can fail like a database that
  is briefly unavailable.
*/
const authenticate = vi.fn(async () => ({
  session: { authToken: 'anonymous', expiresAt: new Date(Date.now() + 60_000), userId: null },
  user: null,
  roles: [],
}));
vi.doMock('@/auth', () => ({ authenticate }));
vi.doMock('@/db/client', () => ({ getClient: () => null }));
vi.doMock('@/config/server', () => ({ getConfig: () => false }));
vi.doMock('@/methods', () => ({
  runLiveMethod: async () => ({ fetch: async () => ['todo'], watch: () => () => {} }),
}));

let baseUrl = '';
vi.doMock('@/client/clientConfig', () => ({ getClientConfig: () => ({ baseUrl }) }));
vi.doMock('@/auth/client', () => ({ getAuthToken: () => null, getClientInfo: () => undefined }));

const { default: realIo } =
  await vi.importActual<typeof import('socket.io-client')>('socket.io-client');
let clientSocket: ClientSocket | undefined;
vi.doMock('socket.io-client', () => ({
  default: (...args: Parameters<typeof realIo>) => (clientSocket = realIo(...args)),
}));

const { default: server } = await import('./server');
const { default: client, subscribeLiveQuery } = await import('./client');

const databaseError = new Error('Server selection timed out');

describe('websocket connections refused by the server', () => {
  let httpServer: HttpServer;
  let unsubscribe: (() => void) | undefined;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    httpServer = createServer();
    await server.init({ httpServer, channels: [new ServerChannel('public')] });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    unsubscribe?.();
    clientSocket?.disconnect();
    await new Promise<unknown>((resolve) => httpServer.close(resolve));
    vi.restoreAllMocks();
  });

  test('are retried until the server accepts them, then resume live queries and channels', async () => {
    authenticate.mockRejectedValueOnce(databaseError).mockRejectedValueOnce(databaseError);
    const onData = vi.fn();
    const onMessage = vi.fn();

    client.init({ channels: [] });
    client.on({ category: 'public', listener: onMessage });
    client.joinChannel({ category: 'public', id: 'room' });
    unsubscribe = subscribeLiveQuery('todos.live', {}, onData);

    await vi.waitFor(() => expect(onData).toHaveBeenCalledWith(['todo']), { timeout: 8000 });
    server.broadcast({ category: 'public', id: 'room', data: 'hello' });
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledWith('hello'));
  }, 10_000);
});
