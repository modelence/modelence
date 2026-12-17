import { request as httpRequest, createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import { connect as netConnect, createServer as createNetServer } from 'node:net';
import type { Server as NetServer, Socket } from 'node:net';
import { Duplex } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { proxyRequest, proxyUpgrade } from './proxy';

type Server = HttpServer | NetServer;

const servers: Server[] = [];
const sockets = new Set<Socket>();

function trackServer<T extends Server>(server: T): T {
  servers.push(server);
  return server;
}

function trackSocket(socket: Socket): Socket {
  sockets.add(socket);
  socket.once('close', () => sockets.delete(socket));
  return socket;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Server did not bind to a port');
  }
  return address.port;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function withTimeout<T>(promise: Promise<T>, ms = 2000): Promise<T> {
  let timer!: NodeJS.Timeout;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function connected(socket: Socket): Promise<void> {
  return new Promise((resolve) => socket.once('connect', () => resolve()));
}

type GetOutcome = 'end' | 'error' | 'close' | 'request-error';

function get(
  port: number,
  path: string
): Promise<{ status: number; body: string; outcome: GetOutcome }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: { status: number; body: string; outcome: GetOutcome }): void => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    const request = httpRequest({ host: '127.0.0.1', port, path }, (response) => {
      let body = '';
      const result = (outcome: GetOutcome) => ({
        status: response.statusCode ?? 0,
        body,
        outcome,
      });
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('end', () => finish(result('end')));
      response.on('error', () => finish(result('error')));
      response.on('close', () => finish(result('close')));
    });
    request.on('error', () => finish({ status: 0, body: '', outcome: 'request-error' }));
    request.end();
  });
}

function parseHeaders(raw: string): Map<string, string> {
  const headers = new Map<string, string>();
  for (const line of raw.split('\r\n').slice(1)) {
    if (!line) {
      break;
    }
    const separator = line.indexOf(':');
    if (separator !== -1) {
      headers.set(line.slice(0, separator).trim().toLowerCase(), line.slice(separator + 1).trim());
    }
  }
  return headers;
}

const upgradeRequest = [
  'GET /chat HTTP/1.1',
  'Host: example.test',
  'Connection: Upgrade',
  'Upgrade: websocket',
  'X-Forwarded-For: 203.0.113.7',
  '',
  '',
].join('\r\n');

afterEach(async () => {
  for (const socket of sockets) {
    socket.destroy();
  }
  sockets.clear();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        })
    )
  );
});

describe('proxyRequest', () => {
  it('keeps serving after the upstream response errors mid-body', async () => {
    const upstream = trackServer(
      createHttpServer((request, response) => {
        if (request.url === '/drop') {
          response.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '10' });
          response.write('hello', () => {
            response.socket?.destroy();
          });
          return;
        }
        response.end('ok');
      })
    );
    const upstreamPort = await listen(upstream);
    const proxy = trackServer(
      createHttpServer((request, response) => {
        proxyRequest(request, response, upstreamPort, null);
      })
    );
    const proxyPort = await listen(proxy);

    const dropped = await get(proxyPort, '/drop');
    expect(['close', 'error', 'request-error']).toContain(dropped.outcome);

    const after = await get(proxyPort, '/ok');
    expect(after).toMatchObject({ status: 200, body: 'ok', outcome: 'end' });
  });
});

describe('proxyUpgrade', () => {
  it('closes the upstream socket when the proxy destroys the upgraded client socket', async () => {
    const upstreamConnected = deferred();
    const upstreamClosed = deferred();
    let received = '';
    const upstream = trackServer(
      createNetServer((socket) => {
        trackSocket(socket);
        socket.on('data', (chunk) => {
          received += chunk.toString();
          if (received.includes('\r\n\r\n')) {
            upstreamConnected.resolve();
          }
        });
        socket.once('close', () => upstreamClosed.resolve());
      })
    );
    const upstreamPort = await listen(upstream);
    let clientSide!: Duplex;
    const proxy = trackServer(createHttpServer());
    proxy.on('upgrade', (request, socket, head) => {
      clientSide = socket;
      proxyUpgrade(request, socket, head, upstreamPort);
    });
    const proxyPort = await listen(proxy);

    const client = trackSocket(netConnect(proxyPort, '127.0.0.1'));
    await connected(client);
    client.write(upgradeRequest);
    await withTimeout(upstreamConnected.promise);

    clientSide.destroy();
    await withTimeout(upstreamClosed.promise);
    client.destroy();
  });

  it('does not write an upgrade when the client is already gone', async () => {
    const upstreamConnected = deferred();
    const upstreamClosed = deferred();
    let received = '';
    const upstream = trackServer(
      createNetServer((socket) => {
        trackSocket(socket);
        socket.on('data', (chunk) => {
          received += chunk.toString();
        });
        socket.once('close', () => upstreamClosed.resolve());
        upstreamConnected.resolve();
      })
    );
    const upstreamPort = await listen(upstream);

    const request = {
      method: 'GET',
      url: '/chat',
      httpVersion: '1.1',
      rawHeaders: ['Host', 'example.test', 'Connection', 'Upgrade', 'Upgrade', 'websocket'],
      headers: { host: 'example.test', connection: 'Upgrade', upgrade: 'websocket' },
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as IncomingMessage;
    const client = new Duplex({
      read() {},
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    Object.defineProperty(client, 'destroyed', { get: () => true });

    proxyUpgrade(request, client, Buffer.alloc(0), upstreamPort);
    await withTimeout(upstreamConnected.promise);
    await withTimeout(upstreamClosed.promise);
    expect(received).toBe('');
  });

  it('forwards the client address and host headers on upgrades', async () => {
    const handshake = deferred<string>();
    const upstream = trackServer(
      createNetServer((socket) => {
        trackSocket(socket);
        let data = '';
        socket.on('data', (chunk) => {
          data += chunk.toString();
          if (data.includes('\r\n\r\n')) {
            handshake.resolve(data);
            socket.write(
              'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
            );
          }
        });
      })
    );
    const upstreamPort = await listen(upstream);
    const proxy = trackServer(createHttpServer());
    proxy.on('upgrade', (request, socket, head) => {
      proxyUpgrade(request, socket, head, upstreamPort);
    });
    const proxyPort = await listen(proxy);

    const client = trackSocket(netConnect(proxyPort, '127.0.0.1'));
    await connected(client);
    client.write(upgradeRequest);

    const headers = parseHeaders(await withTimeout(handshake.promise));
    expect(headers.get('x-forwarded-for')).toBe('203.0.113.7, 127.0.0.1');
    expect(headers.get('x-forwarded-proto')).toBe('http');
    expect(headers.get('x-forwarded-host')).toBe('example.test');
    expect(headers.get('connection')?.toLowerCase()).toBe('upgrade');
    expect(headers.get('upgrade')?.toLowerCase()).toBe('websocket');
  });
});
