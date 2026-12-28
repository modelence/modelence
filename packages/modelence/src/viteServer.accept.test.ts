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

  async function headResponse(path: string, accept?: string) {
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
    return res;
  }

  async function head(path: string, accept?: string) {
    return (await headResponse(path, accept)).statusCode;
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

  const NAVIGATION = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,*/*;q=0.8';
  const IMAGE = 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5';

  test.each([
    ['/users/john.doe', NAVIGATION, 200],
    ['/docs/v1.2', NAVIGATION, 200],
    ['/users/john.doe', 'TEXT/HTML', 200],
    ['/favicon.ico', IMAGE, 404],
    ['/assets/app.js', undefined, 404],
    ['/assets/app.js', 'text/html;q=0, */*', 404],
    ['/assets/app.js', 'text/html+xml, */*', 404],
    ['/api/files/report.pdf', NAVIGATION, 404],
  ] as const)('%s with Accept %s returns %i', async (path, accept, status) => {
    expect(await head(path, accept)).toBe(status);
  });

  test('keeps a cache from serving an asset 404 to a page navigation', async () => {
    const res = await headResponse('/users/john.doe', '*/*');
    expect(res.statusCode).toBe(404);
    expect(res.headers.vary).toBe('Accept');
  });
});
