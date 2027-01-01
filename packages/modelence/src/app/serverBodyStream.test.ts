import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import type { AppServer } from '../types';
import { Module } from './module';

vi.doMock('../telemetry', () => ({
  logError: vi.fn(),
  logInfo: vi.fn(),
  captureError: vi.fn(),
}));
vi.doMock('../auth/session', () => ({
  authenticate: vi.fn(async () => ({ session: null, user: null })),
  clearAuthTokenCookie: vi.fn(),
  issueLinkNonce: vi.fn(),
}));
vi.doMock('@/config/server', () => ({
  getConfig: vi.fn(() => undefined),
}));
vi.doMock('@/config/local', () => ({
  getLocalSiteUrl: vi.fn(() => 'http://localhost:3000'),
}));
vi.doMock('../system', () => ({
  isSetupRequired: vi.fn(() => false),
}));
vi.doMock('../db/client', () => ({
  getMongodbUri: vi.fn(() => undefined),
}));
vi.doMock('./securityConfig', () => ({
  getSecurityConfig: vi.fn(() => ({})),
}));
vi.doMock('./websocketConfig', () => ({
  getWebsocketConfig: vi.fn(() => null),
}));
vi.doMock('../auth/providers/google', () => ({
  default: () => ((_req, _res, next) => next()) as import('express').RequestHandler,
}));
vi.doMock('../auth/providers/github', () => ({
  default: () => ((_req, _res, next) => next()) as import('express').RequestHandler,
}));

const { startServer } = await import('./server');

describe('app/server body stream preservation', () => {
  const originalPort = process.env.PORT;
  let activeHttpServer: HttpServer | null = null;

  beforeEach(() => {
    process.env.PORT = '0';
  });

  afterEach(async () => {
    if (originalPort === undefined) {
      delete process.env.PORT;
    } else {
      process.env.PORT = originalPort;
    }
    if (activeHttpServer) {
      await new Promise<void>((resolve) => activeHttpServer!.close(() => resolve()));
      activeHttpServer = null;
    }
  });

  test('preserves raw request streams for AppServer.handler on JSON, form, and malformed payloads while parsing module routes', async () => {
    const appServer: AppServer = {
      init: async ({ httpServer }) => {
        activeHttpServer = httpServer;
      },
      handler: async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        res.status(200).json({
          rawBody: Buffer.concat(chunks).toString('utf8'),
          parsedBody: req.body ?? null,
        });
      },
    };

    const echoModule = new Module('echo', {
      routes: [
        {
          path: '/api/module-echo',
          handlers: {
            post: async (params) => ({ data: params.body }),
          },
        },
      ],
    });

    await startServer(appServer, { combinedModules: [echoModule], channels: [] });

    await new Promise<void>((resolve) => {
      if (activeHttpServer?.listening) {
        resolve();
      } else {
        activeHttpServer?.once('listening', () => resolve());
      }
    });

    const port = (activeHttpServer!.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // JSON request reaching AppServer.handler keeps its unconsumed stream
    const jsonRes = await fetch(`${baseUrl}/next/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"hello":"world"}',
    });
    expect(jsonRes.status).toBe(200);
    expect(await jsonRes.json()).toEqual({
      rawBody: '{"hello":"world"}',
      parsedBody: null,
    });

    // URL-encoded form submission reaching AppServer.handler keeps its unconsumed stream
    const formRes = await fetch(`${baseUrl}/next/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'foo=bar&baz=1',
    });
    expect(formRes.status).toBe(200);
    expect(await formRes.json()).toEqual({
      rawBody: 'foo=bar&baz=1',
      parsedBody: null,
    });

    // Malformed JSON reaching AppServer.handler is not intercepted by Express error middleware
    const badJsonRes = await fetch(`${baseUrl}/next/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-json',
    });
    expect(badJsonRes.status).toBe(200);
    expect(await badJsonRes.json()).toEqual({
      rawBody: '{not-json',
      parsedBody: null,
    });

    // Module routes still receive parsed request bodies via per-route middleware
    const moduleRes = await fetch(`${baseUrl}/api/module-echo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"ok":true}',
    });
    expect(moduleRes.status).toBe(200);
    expect(await moduleRes.json()).toEqual({ ok: true });
  });
});
