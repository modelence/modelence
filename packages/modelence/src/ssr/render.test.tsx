import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { Writable } from 'node:stream';
import React from 'react';
import { QueryClient } from '@tanstack/react-query';
import type { Context } from '../methods/types';
import type { SessionInitPayload } from '../client/session';

// Mock the in-process method bridge. `_system.session.init` would normally
// require the full methods runtime; here we return a fixed payload so the
// stream renderer can run in isolation.
const mockCallInProcessMethod = vi.fn<() => Promise<SessionInitPayload>>();
vi.doMock('./callInProcess', () => ({
  callInProcessMethod: mockCallInProcessMethod,
}));

// The render module pulls in AppProvider + ModelenceQueryProvider, which
// transitively need the Modelence app server. Replace them with thin
// passthrough components so we only exercise the streaming pipeline.
vi.doMock('../client/AppProvider', () => ({
  AppProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.doMock('../client/queryProvider', () => ({
  ModelenceQueryProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

// Likewise, side-effect-only installers — no-op.
vi.doMock('../client/session', () => ({
  _parseSessionUser: (u: unknown) => u,
  _setSsrSessionResolver: vi.fn(),
}));
vi.doMock('../config/client', () => ({
  _setSsrConfigResolver: vi.fn(),
}));

const { renderSsrTreeStream, SsrClientDisconnectedError } = await import('./render');
const { getSsrContext } = await import('./context');

function makeCallContext(): Context {
  // The stream renderer treats Context as opaque; it's only passed to the
  // (mocked) callInProcessMethod. A bare object is sufficient.
  return {} as Context;
}

function collectInto(): { dest: Writable; buffer: () => string; ended: () => boolean } {
  const chunks: string[] = [];
  let ended = false;
  const dest = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString('utf8'));
      callback();
    },
    final(callback) {
      ended = true;
      callback();
    },
  });
  return {
    dest,
    buffer: () => chunks.join(''),
    ended: () => ended,
  };
}

function renderSuspendedStream(onError: (error: unknown) => void) {
  const never = new Promise<never>(() => {});

  function Suspended(): React.ReactNode {
    throw never;
  }

  return renderSsrTreeStream({
    callContext: makeCallContext(),
    loadingElement: null,
    routesElement: (
      <div>
        shell
        <React.Suspense fallback={<div>fallback</div>}>
          <Suspended />
        </React.Suspense>
      </div>
    ),
    onError,
  });
}

describe('renderSsrTreeStream', () => {
  beforeEach(() => {
    mockCallInProcessMethod.mockReset();
    mockCallInProcessMethod.mockResolvedValue({
      session: { id: 'sess-1', authToken: 'token-1' },
      user: { id: 'user-1', email: 'a@b.c' },
      configs: {},
    } as SessionInitPayload);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('streams full HTML when caller writes prelude + epilogue around pipe()', async () => {
    const handle = await renderSsrTreeStream({
      callContext: makeCallContext(),
      loadingElement: <div>loading</div>,
      routesElement: <main data-testid="content">hello world</main>,
    });

    expect(handle.sessionState).toContain('"user"');
    expect(handle.sessionState).toContain('user-1');

    const { dest, buffer, ended } = collectInto();

    // Caller writes prelude before piping React.
    dest.write('<!doctype html><html><head></head><body><div id="root">');

    await handle.pipe(dest);

    // After pipe() resolves, the underlying destination must STILL be open —
    // this is the regression test for the original bug where react-dom's
    // `destination.end()` closed the response prematurely.
    expect(ended()).toBe(false);

    // Caller writes epilogue.
    dest.write('</div>');
    dest.write(
      `<script id="__MODELENCE_QUERY_STATE__" type="application/json">${handle.getQueryState()}</script>`
    );
    dest.end('</body></html>');

    await new Promise<void>((resolve) => dest.on('finish', () => resolve()));

    const html = buffer();
    expect(html).toMatch(/^<!doctype html><html><head><\/head><body><div id="root">/);
    expect(html).toContain('hello world');
    expect(html).toContain('__MODELENCE_QUERY_STATE__');
    expect(html).toMatch(/<\/body><\/html>$/);
    expect(ended()).toBe(true);
  });

  test('getQueryState() throws if called before pipe() resolves', async () => {
    const handle = await renderSsrTreeStream({
      callContext: makeCallContext(),
      loadingElement: null,
      routesElement: <div>tree</div>,
    });

    expect(() => handle.getQueryState()).toThrow(/before stream finished/);
  });

  test('getQueryState() returns serialized dehydrated state after pipe() resolves', async () => {
    const handle = await renderSsrTreeStream({
      callContext: makeCallContext(),
      loadingElement: null,
      routesElement: <div>tree</div>,
    });

    const { dest } = collectInto();
    await handle.pipe(dest);

    // No queries ran, so the dehydrated state is an empty cache. Critically
    // the call must succeed (not throw) and return parseable JSON.
    const state = handle.getQueryState();
    expect(() => JSON.parse(state)).not.toThrow();
    const parsed = JSON.parse(state) as { queries?: unknown[]; mutations?: unknown[] };
    expect(Array.isArray(parsed.queries)).toBe(true);
  });

  test('invokes onShellReady callback exactly once before pipe() begins writing', async () => {
    const onShellReady = vi.fn<() => void>();

    const handle = await renderSsrTreeStream({
      callContext: makeCallContext(),
      loadingElement: null,
      routesElement: <p>shell</p>,
      onShellReady,
    });

    // Shell is ready by the time the handle resolves.
    expect(onShellReady).toHaveBeenCalledTimes(1);

    const { dest } = collectInto();
    await handle.pipe(dest);
    expect(onShellReady).toHaveBeenCalledTimes(1);
  });

  test('aborts React stream and clears QueryClient when destination closes early during Suspense', async () => {
    const clearSpy = vi.spyOn(QueryClient.prototype, 'clear');
    const onError = vi.fn<(error: unknown) => void>();
    const handle = await renderSuspendedStream(onError);

    const { dest } = collectInto();
    const pipePromise = handle.pipe(dest);

    dest.destroy();

    await expect(pipePromise).rejects.toBeInstanceOf(SsrClientDisconnectedError);
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalled();
    expect(() => handle.getQueryState()).toThrow(/before stream finished/);
    expect(dest.listenerCount('close')).toBe(0);
    expect(dest.listenerCount('error')).toBe(0);
  });

  test('aborts React stream and clears QueryClient when destination emits error mid-stream', async () => {
    const clearSpy = vi.spyOn(QueryClient.prototype, 'clear');
    const onError = vi.fn<(error: unknown) => void>();
    const handle = await renderSuspendedStream(onError);

    const { dest } = collectInto();
    const pipePromise = handle.pipe(dest);
    const socketError = new Error('socket reset');

    dest.destroy(socketError);

    const rejected = await pipePromise.catch((err) => err);
    expect(rejected).toBeInstanceOf(SsrClientDisconnectedError);
    expect((rejected as InstanceType<typeof SsrClientDisconnectedError>).cause).toBe(socketError);
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalled();
    expect(dest.listenerCount('close')).toBe(0);
    expect(dest.listenerCount('error')).toBe(0);
  });

  test('aborts React stream and clears QueryClient when destination is already destroyed before pipe()', async () => {
    const clearSpy = vi.spyOn(QueryClient.prototype, 'clear');
    const onError = vi.fn<(error: unknown) => void>();
    const handle = await renderSuspendedStream(onError);

    const { dest } = collectInto();
    dest.destroy();

    await expect(handle.pipe(dest)).rejects.toBeInstanceOf(SsrClientDisconnectedError);
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalled();
  });

  test('aborts React stream, destroys destination, and clears QueryClient when write fails', async () => {
    const clearSpy = vi.spyOn(QueryClient.prototype, 'clear');
    const onError = vi.fn<(error: unknown) => void>();
    const handle = await renderSuspendedStream(onError);

    const failingDest = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error('write failed'));
      },
    });

    const pipePromise = handle.pipe(failingDest);
    const closed = new Promise<void>((resolve) => failingDest.once('close', () => resolve()));

    const rejected = await pipePromise.catch((err) => err);
    await closed;
    expect(rejected).toBeInstanceOf(SsrClientDisconnectedError);
    const cause = (rejected as InstanceType<typeof SsrClientDisconnectedError>).cause;
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toBe('write failed');
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalled();
    expect(failingDest.destroyed).toBe(true);
    expect(failingDest.listenerCount('close')).toBe(0);
    expect(failingDest.listenerCount('error')).toBe(0);
  });

  test('clears QueryClient when shell rendering fails', async () => {
    const clearSpy = vi.spyOn(QueryClient.prototype, 'clear');
    const onError = vi.fn<(error: unknown) => void>();

    function BadShell(): React.ReactNode {
      throw new Error('shell boom');
    }

    await expect(
      renderSsrTreeStream({
        callContext: makeCallContext(),
        loadingElement: null,
        routesElement: <BadShell />,
        onError,
      })
    ).rejects.toThrow('shell boom');

    expect(clearSpy).toHaveBeenCalledTimes(1);
  });

  test('rejects with the original error (not SsrClientDisconnectedError) when final() throws', async () => {
    const clearSpy = vi.spyOn(QueryClient.prototype, 'clear');

    function UnserializableData() {
      getSsrContext()?.queryClient.setQueryData(['bad'], BigInt(42));
      return <div>rendered</div>;
    }

    const handle = await renderSsrTreeStream({
      callContext: makeCallContext(),
      loadingElement: null,
      routesElement: <UnserializableData />,
    });

    const { dest } = collectInto();
    const rejected = await handle.pipe(dest).catch((err) => err);

    expect(rejected).toBeInstanceOf(TypeError);
    expect(rejected).not.toBeInstanceOf(SsrClientDisconnectedError);
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(dest.destroyed).toBe(true);
    expect(dest.listenerCount('close')).toBe(0);
    expect(dest.listenerCount('error')).toBe(0);
  });

  test('removes destination close and error listeners after normal pipe() completion', async () => {
    const clearSpy = vi.spyOn(QueryClient.prototype, 'clear');
    const handle = await renderSsrTreeStream({
      callContext: makeCallContext(),
      loadingElement: null,
      routesElement: <div>done</div>,
    });

    const { dest } = collectInto();
    await handle.pipe(dest);

    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(dest.listenerCount('close')).toBe(0);
    expect(dest.listenerCount('error')).toBe(0);
  });

  test('completes cleanly and aborts on disconnect against a real http.ServerResponse', async () => {
    const clearSpy = vi.spyOn(QueryClient.prototype, 'clear');
    const onError = vi.fn<(error: unknown) => void>();
    let pipePromise!: Promise<void>;
    let resolvePipeStarted!: () => void;
    const pipeStarted = new Promise<void>((resolve) => {
      resolvePipeStarted = resolve;
    });

    const server = createHttpServer(async (req, res) => {
      if (req.url === '/ok') {
        const handle = await renderSsrTreeStream({
          callContext: makeCallContext(),
          loadingElement: null,
          routesElement: <main>http ok</main>,
        });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.write('<div id="root">');
        await handle.pipe(res);
        res.write(`</div><script>${handle.getQueryState()}</script>`);
        res.end();
        return;
      }

      const handle = await renderSuspendedStream(onError);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.write('<div id="root">');
      pipePromise = handle.pipe(res);
      pipePromise.catch(() => {});
      resolvePipeStarted();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Failed to bind test server');
      }

      // 1. Normal completion: ServerResponse emits 'close' after end(), no false disconnect.
      const okRes = await fetch(`http://127.0.0.1:${addr.port}/ok`);
      expect(okRes.status).toBe(200);
      const html = await okRes.text();
      expect(html).toContain('http ok');
      expect(html).toContain('<script>');
      expect(clearSpy).toHaveBeenCalledTimes(1);

      // 2. Premature client abort while Suspense is pending: rejects with SsrClientDisconnectedError.
      await new Promise<void>((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port: addr.port, path: '/abort' }, (res) => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        });
        req.on('error', reject);
        req.end();
      });

      await pipeStarted;
      await expect(pipePromise).rejects.toBeInstanceOf(SsrClientDisconnectedError);
      expect(clearSpy).toHaveBeenCalledTimes(2);
      expect(onError).toHaveBeenCalled();
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
