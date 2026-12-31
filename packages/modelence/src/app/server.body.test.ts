import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { startServer } from './server';

let server: Server;
let url: string;

beforeAll(async () => {
  vi.stubEnv('MODELENCE_PORT', '0');
  await startServer(
    {
      async init({ httpServer }) {
        server = httpServer;
      },
      async handler(req, res) {
        req.setEncoding('utf8');
        let body = '';
        for await (const chunk of req) body += chunk;
        res.send(body);
      },
    },
    { combinedModules: [], channels: [] }
  );
  if (!server.listening) await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port');
  url = `http://127.0.0.1:${address.port}/echo`;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
});

test.each([
  ['application/json', '{"value":"hello"}'],
  ['application/x-www-form-urlencoded', 'value=hello+world'],
])('passes an unread %s body to the app handler', async (contentType, body) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body,
  });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(body);
});

test('passes a bodyless request to the app handler', async () => {
  const response = await fetch(url);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('');
});
