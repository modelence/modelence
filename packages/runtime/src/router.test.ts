import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { startRouter } from './router';

describe('startRouter keep-alive', () => {
  let server: Server | null = null;

  afterEach(async () => {
    vi.unstubAllEnvs();
    server?.closeAllConnections();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
  });

  async function start(): Promise<Server> {
    // An app port keeps the router from adding its own signal handlers. No
    // request here reaches the app.
    server = startRouter([], 0, 1);
    await new Promise<void>((resolve) => server!.once('listening', resolve));
    return server;
  }

  it('keeps idle connections open longer than a load balancer does', async () => {
    const { keepAliveTimeout, headersTimeout } = await start();

    // AWS ALB reuses a connection for up to 60s by default.
    expect(keepAliveTimeout).toBe(65_000);
    expect(headersTimeout).toBeGreaterThan(keepAliveTimeout);
  });

  it('honors MODELENCE_KEEP_ALIVE_TIMEOUT_MS', async () => {
    vi.stubEnv('MODELENCE_KEEP_ALIVE_TIMEOUT_MS', '310000');
    const { keepAliveTimeout, headersTimeout } = await start();

    expect(keepAliveTimeout).toBe(310_000);
    expect(headersTimeout).toBeGreaterThan(keepAliveTimeout);
  });

  it('answers a second request on a connection that sat idle past the Node default', async () => {
    const { port } = (await start()).address() as AddressInfo;
    const socket = connect(port, '127.0.0.1');
    const closed = new Promise<string>((resolve) => socket.once('close', () => resolve('closed')));
    const get = () => {
      const response = new Promise<string>((resolve) =>
        socket.once('data', (chunk) => resolve(String(chunk)))
      );
      socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
      return Promise.race([response, closed]);
    };

    // The app is not running, so the router answers 503 itself.
    expect(await get()).toContain('503');
    // Node closes idle connections 5s after a response, plus a 1s grace period.
    await new Promise((resolve) => setTimeout(resolve, 6500));
    expect(await get()).toContain('503');
    socket.destroy();
  });
});
