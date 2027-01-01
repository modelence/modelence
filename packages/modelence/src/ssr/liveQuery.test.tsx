import { afterEach, expect, test, vi } from 'vitest';
import { Writable } from 'node:stream';
import React, { Suspense } from 'react';
import { JSDOM } from 'jsdom';
import { useSuspenseQuery } from '@tanstack/react-query';

// Renders a suspense live query on the server, then hydrates the response in
// jsdom through the real renderApp() and query provider.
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
const subscribeLiveQuery = vi.fn(
  (_method: string, _args: unknown, onData: (data: unknown) => void) => {
    setTimeout(() => onData(['milk']), 0);
    return () => undefined;
  }
);
vi.doMock('../websocket/client', () => ({
  startWebsockets: vi.fn(),
  reconnectWebsockets: vi.fn(),
  subscribeLiveQuery,
}));

// Not react-dom/client or renderApp yet: they must load after the DOM exists.
const { renderSsrTreeStream } = await import('./render');
const { modelenceLiveQuery } = await import('../client/query');

function Todos() {
  const { data } = useSuspenseQuery(modelenceLiveQuery<string[]>('todos.live'));
  return (
    <ul>
      {data.map((todo) => (
        <li key={todo}>{todo}</li>
      ))}
    </ul>
  );
}

const page = (
  <Suspense fallback={<p>loading</p>}>
    <Todos />
  </Suspense>
);

async function renderResponse() {
  const handle = await renderSsrTreeStream({
    callContext: {} as never,
    loadingElement: null,
    routesElement: page,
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
      chunks.push('<!doctype html><html><head></head><body>');
      chunks.push(
        `<script id="__MODELENCE_STATE__" type="application/json">${handle.sessionState}</script>`
      );
      chunks.push('<div id="root">');
    },
  });
  return {
    html: chunks.join('') + '</div></body></html>',
    queryState: handle.getQueryState(),
  };
}

const GLOBALS = ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'reportError'] as const;
// Descriptors, not values: Node 21+ defines `navigator` as a getter-only global.
const savedGlobals = new Map(
  GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
);

afterEach(() => {
  for (const [key, descriptor] of savedGlobals) {
    if (descriptor) {
      Object.defineProperty(globalThis, key, descriptor);
    } else {
      Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('the response finishes with the fallback and the live query loads after hydration', async () => {
  const { html, queryState } = await renderResponse();

  expect(html).toContain('<p>loading</p>');
  expect(html).not.toContain('milk');
  expect(queryState).not.toContain('todos.live');
  expect(subscribeLiveQuery).not.toHaveBeenCalled();

  const dom = new JSDOM(html, { url: 'http://localhost/' });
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
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

  const { renderApp } = await import('../client/renderApp');
  renderApp({ loadingElement: null, routesElement: page });
  await vi.waitFor(() => {
    expect(dom.window.document.querySelector('li')?.textContent).toBe('milk');
  });

  expect(subscribeLiveQuery).toHaveBeenCalledWith(
    'todos.live',
    {},
    expect.any(Function),
    expect.any(Function)
  );
  expect(recoverableErrors).toEqual([]);
  // the server and client renderers share one process here, which a browser never does
  const errors = consoleError.mock.calls.filter(
    ([message]) => !String(message).startsWith('Detected multiple renderers')
  );
  expect(errors).toEqual([]);
  consoleError.mockRestore();
});
