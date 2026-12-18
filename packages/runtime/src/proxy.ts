import {
  Agent,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { connect as netConnect } from 'node:net';
import type { Duplex } from 'node:stream';
import { log } from './log';
import { sendFile } from './static';

const HOP_BY_HOP_HEADERS = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

type OutgoingHeaders = Record<string, string | string[] | undefined>;

function withoutHopByHop(
  headers: IncomingHttpHeaders,
  keep: readonly string[] = []
): OutgoingHeaders {
  const result: OutgoingHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    const lowerCaseName = name.toLowerCase();
    if (!HOP_BY_HOP_HEADERS.includes(lowerCaseName) || keep.includes(lowerCaseName)) {
      result[name] = value;
    }
  }
  return result;
}

function forwardedHeaders(request: IncomingMessage, keep: readonly string[] = []): OutgoingHeaders {
  const headers = withoutHopByHop(request.headers, keep);
  const clientAddress = request.socket.remoteAddress || '';
  headers['x-forwarded-for'] = headers['x-forwarded-for']
    ? headers['x-forwarded-for'] + ', ' + clientAddress
    : clientAddress;
  headers['x-forwarded-proto'] = headers['x-forwarded-proto'] || 'http';
  headers['x-forwarded-host'] = headers['x-forwarded-host'] || request.headers.host || '';
  return headers;
}

const agent = new Agent({ keepAlive: true });

/*
  Forwards a request to the app. With a fallbackFile, a 404 from the app is
  answered with that file instead: the browser asked for a page the app has
  no route for, so it is a client-side route of the mounted single-page app.
*/
export function proxyRequest(
  request: IncomingMessage,
  response: ServerResponse,
  appPort: number,
  fallbackFile: string | null
): void {
  const upstream = httpRequest(
    {
      host: '127.0.0.1',
      port: appPort,
      method: request.method,
      path: request.url,
      headers: forwardedHeaders(request),
      agent,
    },
    (upstreamResponse) => {
      upstreamResponse.on('error', (error: NodeJS.ErrnoException) => {
        if (response.destroyed) {
          // The browser left first; the error is only the aborted request.
          return;
        }
        log('Proxy response error: ' + error.message);
        response.destroy();
      });
      if (fallbackFile && upstreamResponse.statusCode === 404) {
        upstreamResponse.resume();
        sendFile(response, fallbackFile);
        return;
      }
      response.writeHead(
        upstreamResponse.statusCode || 502,
        upstreamResponse.statusMessage,
        withoutHopByHop(upstreamResponse.headers)
      );
      upstreamResponse.pipe(response);
    }
  );
  // A browser that goes away (a closed tab, an aborted fetch) ends the
  // upstream request too, so streams and long polls don't outlive it.
  response.on('close', () => {
    if (!response.writableFinished) {
      upstream.destroy();
    }
  });
  upstream.on('error', (error: NodeJS.ErrnoException) => {
    if (response.destroyed) {
      // The browser left first; the error is only the aborted request.
      return;
    }
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response
      .writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '2' })
      .end('Application is starting');
    if (error.code !== 'ECONNREFUSED') {
      log('Proxy error: ' + error.message);
    }
  });
  request.pipe(upstream);
}

// WebSockets and other upgrades go straight through to the app's socket.
export function proxyUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  appPort: number
): void {
  const upstream = netConnect(appPort, '127.0.0.1', () => {
    if (socket.destroyed) {
      upstream.destroy();
      return;
    }
    const headers = forwardedHeaders(request, ['connection', 'upgrade']);
    const lines = [`${request.method} ${request.url} HTTP/${request.httpVersion}`];
    for (const [name, value] of Object.entries(headers)) {
      if (value === undefined) {
        continue;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          lines.push(`${name}: ${item}`);
        }
      } else {
        lines.push(`${name}: ${value}`);
      }
    }
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length > 0) {
      upstream.write(head);
    }
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
  socket.once('end', () => upstream.destroy());
  upstream.once('end', () => socket.destroy());
  socket.once('close', () => upstream.destroy());
  upstream.once('close', () => socket.destroy());
}
