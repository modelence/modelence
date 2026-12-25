import express from 'express';
import { once } from 'node:events';
import { request } from 'node:http';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { viteServer } from './viteServer';

describe('SSR document negotiation', () => {
  const app = express();
  const server = app.listen(0, '127.0.0.1');

  beforeAll(async () => {
    viteServer.enableSsr();
    app.use((req, res, next) => {
      viteServer.handler(req, res).catch(next);
    });
    if (!server.listening) await once(server, 'listening');
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  async function head(path: string, accept?: string) {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test address');
    const req = request({
      hostname: '127.0.0.1',
      port: address.port,
      method: 'HEAD',
      path,
      headers: accept === undefined ? {} : { accept },
    });
    const response = once(req, 'response');
    req.end();
    const [res] = await response;
    res.resume();
    return res.statusCode;
  }

  test.each([
    [undefined, 200],
    ['*/*', 200],
    ['TEXT/HTML', 200],
    ['text/*', 200],
    ['application/json, text/html;q=0.2', 200],
    ['application/json', 404],
    ['text/html+xml', 404],
    ['text/html;q=0', 404],
    ['text/html;q=0, */*;q=1', 404],
    ['*/*;q=0', 404],
  ] as const)('Accept %s returns %i', async (accept, status) => {
    expect(await head('/invoices', accept)).toBe(status);
  });

  test.each(['/api/invoices', '/assets/app.js'])('still excludes %s', async (path) => {
    expect(await head(path, '*/*')).toBe(404);
  });
});
