import { describe, test, expect, vi, afterEach } from 'vitest';
import { Writable } from 'node:stream';
import React, { Suspense } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { JSDOM } from 'jsdom';

vi.doMock('./callInProcess', () => ({
  callInProcessMethod: vi.fn(async () => ({ user: null, configs: {} })),
}));
const Passthrough = ({ children }: { children: React.ReactNode }) => <>{children}</>;
vi.doMock('../client/AppProvider', () => ({ AppProvider: Passthrough }));
vi.doMock('../client', () => ({ AppProvider: Passthrough }));
vi.doMock('../client/session', () => ({
  _parseSessionUser: (u: unknown) => u,
  _setSsrSessionResolver: vi.fn(),
  hydrateSession: vi.fn(),
  startSessionHeartbeat: vi.fn(async () => undefined),
  revalidateSessionOnPageShow: vi.fn(),
}));
vi.doMock('../config/client', () => ({ _setSsrConfigResolver: vi.fn() }));
vi.doMock('../websocket/client', () => ({
  startWebsockets: vi.fn(),
  reconnectWebsockets: vi.fn(),
  subscribeLiveQuery: (_name: string, _args: unknown, onData: (data: string) => void) => {
    setTimeout(() => onData('buy milk'), 0);
    return () => undefined;
  },
}));

// Not react-dom/client or renderApp yet: they must load after the DOM exists.
const { renderSsrTreeStream } = await import('./render');
const { modelenceLiveQuery } = await import('../client/query');

function Todos() {
  const { data } = useSuspenseQuery(modelenceLiveQuery<string>('todos.live'));
  return <p>{data}</p>;
}

function Page() {
  return (
    <Suspense fallback={<p>loading</p>}>
      <Todos />
    </Suspense>
  );
}

function ServerOnlyFailure() {
  if (typeof window === 'undefined') {
    throw new Error('server only failure');
  }
  return <p>client content</p>;
}

function Where() {
  return <p>{typeof window === 'undefined' ? 'server' : 'client'}</p>;
}

let queryState = '';

async function renderResponse(
  routesElement: React.ReactNode,
  options: { waitForAll?: boolean; onError?: (error: unknown) => void } = {}
) {
  const handle = await renderSsrTreeStream({
    callContext: {} as never,
    loadingElement: null,
    routesElement,
    ...options,
  });
  const chunks: string[] = [];
  const dest = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  await handle.pipe(dest, {
    onPreamble: () => {
      chunks.push(
        `<!doctype html><html><head></head><body><script id="__MODELENCE_STATE__" type="application/json">${handle.sessionState}</script><div id="root">`
      );
    },
  });
  queryState = handle.getQueryState();
  return chunks.join('') + '</div></body></html>';
}

const GLOBALS = ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'reportError'] as const;
const savedGlobals = new Map(
  GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
);

async function hydrate(html: string, routesElement: React.ReactNode) {
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'dangerously' });
  const recoverableErrors: unknown[] = [];
  const values = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    reportError: (error: unknown) => recoverableErrors.push(error),
  };
  for (const key of GLOBALS) {
    Object.defineProperty(globalThis, key, {
      value: values[key],
      configurable: true,
      writable: true,
    });
  }
  const { renderApp } = await import('../client/renderApp');
  renderApp({ loadingElement: null, routesElement });
  await new Promise((resolve) => setTimeout(resolve, 100));
  return { root: dom.window.document.getElementById('root')!, recoverableErrors };
}

const paragraphs = (root: HTMLElement) => [...root.querySelectorAll('p')].map((p) => p.textContent);

afterEach(() => {
  for (const [key, descriptor] of savedGlobals) {
    if (descriptor) {
      Object.defineProperty(globalThis, key, descriptor);
    } else {
      Reflect.deleteProperty(globalThis, key);
    }
  }
  vi.restoreAllMocks();
});

describe('a live query read with useSuspenseQuery during SSR', () => {
  test.each([false, true])(
    'finishes the response with the fallback (waitForAll: %s)',
    async (waitForAll) => {
      const onError = vi.fn();

      const html = await renderResponse(<Page />, { waitForAll, onError });

      expect(html).toContain('<p>loading</p>');
      expect(onError).not.toHaveBeenCalled();
      expect(queryState).not.toContain('todos.live');
    },
    2000
  );

  test('fails the shell instead of hanging when there is no Suspense boundary', async () => {
    await expect(renderResponse(<Todos />)).rejects.toThrow('no server snapshot');
  }, 2000);

  test('loads the data after hydration with nothing reported', async () => {
    const html = await renderResponse(<Page />);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const { root, recoverableErrors } = await hydrate(html, <Page />);

    expect(paragraphs(root)).toEqual(['buy milk']);
    expect(recoverableErrors).toEqual([]);
    // Both renderers share one React only inside this test.
    const logged = consoleError.mock.calls.filter(
      ([m]) => !String(m).includes('multiple renderers')
    );
    expect(logged).toEqual([]);
  });

  test('still reports other errors the server recovered from', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const routes = (
      <Suspense fallback={<p>loading</p>}>
        <ServerOnlyFailure />
      </Suspense>
    );
    const html = await renderResponse(routes);

    const { root, recoverableErrors } = await hydrate(html, routes);

    expect(paragraphs(root)).toEqual(['client content']);
    expect(recoverableErrors).toHaveLength(1);
    expect(consoleError.mock.calls.flat().join()).not.toContain('digest');
  });

  test('reports a hydration mismatch without reading errorInfo.digest on React 19', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const html = await renderResponse(<Where />);

    const { root, recoverableErrors } = await hydrate(html, <Where />);

    expect(paragraphs(root)).toEqual(['client']);
    expect(recoverableErrors.length).toBeGreaterThan(0);
    expect(consoleError.mock.calls.flat().join()).not.toContain('digest');
  });
});
