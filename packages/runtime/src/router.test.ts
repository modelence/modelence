import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Agent, get, type IncomingMessage, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

describe('startRouter shutdown', () => {
  const signals = ['SIGTERM', 'SIGINT'] as const;
  const listenersBefore = signals.map((signal) => process.listeners(signal));
  let root: string;
  let server: Server;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'modelence-router-'));
  });

  afterEach(async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    signals.forEach((signal, i) => {
      for (const listener of process.listeners(signal)) {
        if (!listenersBefore[i].includes(listener)) {
          process.removeListener(signal, listener);
        }
      }
    });
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('finishes a download in progress, then exits without waiting out its keep-alive', async () => {
    // Larger than the socket buffers, so the response can't finish while the
    // client isn't reading.
    const size = 32 * 1024 * 1024;
    writeFileSync(join(root, 'video.bin'), Buffer.alloc(size));
    const exited = new Promise<string>((resolve) => {
      vi.spyOn(process, 'exit').mockImplementation((() => resolve('exited')) as never);
    });

    server = startRouter([{ path: '/', root, index: null }], 0, null);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const onSigterm = process
      .listeners('SIGTERM')
      .find((listener) => !listenersBefore[0].includes(listener))!;

    // This client keeps the connection open for its next request.
    const agent = new Agent({ keepAlive: true });
    const { port } = server.address() as AddressInfo;
    const response = await new Promise<IncomingMessage>((resolve) =>
      get({ host: '127.0.0.1', port, path: '/video.bin', agent }, resolve)
    );

    onSigterm('SIGTERM');

    let received = 0;
    for await (const chunk of response) {
      received += chunk.length;
    }
    expect(received).toBe(size);

    const timeout = new Promise<string>((resolve) =>
      setTimeout(() => resolve('still running'), 4000)
    );
    expect(await Promise.race([exited, timeout])).toBe('exited');
    agent.destroy();
  });
});
