import { describe, test, expect, vi, afterEach } from 'vitest';
import { Writable } from 'node:stream';
import React from 'react';
import { JSDOM } from 'jsdom';

// Renders a page on the server, assembles the response like the SSR handler,
// then hydrates it in jsdom through the real renderApp().
vi.doMock('./callInProcess', () => ({
  callInProcessMethod: vi.fn(async () => ({ user: null, configs: {} })),
}));
const Passthrough = ({ children }: { children: React.ReactNode }) => <>{children}</>;
vi.doMock('../client/AppProvider', () => ({ AppProvider: Passthrough }));
vi.doMock('../client', () => ({ AppProvider: Passthrough }));
vi.doMock('../client/queryProvider', () => ({
  ModelenceQueryProvider: Passthrough,
  _setSsrQueryClientResolver: vi.fn(),
}));
vi.doMock('../client/query', () => ({ hasConnectedQueryClient: () => false }));
vi.doMock('../client/session', () => ({
  _parseSessionUser: (u: unknown) => u,
  _setSsrSessionResolver: vi.fn(),
  hydrateSession: vi.fn(),
  startSessionHeartbeat: vi.fn(async () => undefined),
  revalidateSessionOnPageShow: vi.fn(),
}));
vi.doMock('../config/client', () => ({ _setSsrConfigResolver: vi.fn() }));

// Not react-dom/client or renderApp yet: they must load after the DOM exists.
const { renderSsrTreeStream } = await import('./render');
const { injectAppHeadTags } = await import('./headTags');

const PRELUDE =
  '<!doctype html><html><head><meta charset="UTF-8" /><title>My App</title></head><body>';

function Field({ label }: { label: string }) {
  const id = React.useId();
  return (
    <p>
      <label htmlFor={id}>{label}</label>
      <input id={id} />
    </p>
  );
}

function Page() {
  return (
    <main>
      <title>Journal | Ember &amp; Oak</title>
      <meta name="description" content="Coffee stories" />
      <meta property="og:title" content="Journal" />
      <h1>Journal</h1>
      <Field label="Name" />
      <Field label="Email" />
    </main>
  );
}

async function renderResponse(): Promise<string> {
  const handle = await renderSsrTreeStream({
    callContext: {} as never,
    loadingElement: null,
    routesElement: <Page />,
  });
  const chunks: string[] = [];
  const dest = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  await handle.pipe(dest, {
    onPreamble: (preamble) => {
      chunks.push(injectAppHeadTags(PRELUDE, preamble));
      chunks.push(
        `<script id="__MODELENCE_STATE__" type="application/json">${handle.sessionState}</script>`
      );
      chunks.push('<div id="root">');
    },
  });
  return chunks.join('') + '</div></body></html>';
}

const GLOBALS = ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'reportError'] as const;
// Descriptors, not values: Node 21+ defines `navigator` as a getter-only global.
const savedGlobals = new Map(
  GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
);

function setGlobals(values: Record<(typeof GLOBALS)[number], unknown>) {
  for (const key of GLOBALS) {
    Object.defineProperty(globalThis, key, {
      value: values[key],
      configurable: true,
      writable: true,
    });
  }
}

afterEach(() => {
  for (const [key, descriptor] of savedGlobals) {
    if (descriptor) {
      Object.defineProperty(globalThis, key, descriptor);
    } else {
      Reflect.deleteProperty(globalThis, key);
    }
  }
});

describe('hydrating an SSR response', () => {
  test('keeps one copy of each head tag and reuses the server HTML', async () => {
    const html = await renderResponse();

    const dom = new JSDOM(html, { url: 'http://localhost/journal' });
    const recoverableErrors: unknown[] = [];
    setGlobals({
      window: dom.window,
      document: dom.window.document,
      // react-dom reads it on load; Node 20 has no global navigator.
      navigator: dom.window.navigator,
      HTMLElement: dom.window.HTMLElement,
      Node: dom.window.Node,
      // React reports hydration mismatches here.
      reportError: (error: unknown) => recoverableErrors.push(error),
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const document = dom.window.document;
    const serverMain = document.querySelector('main');

    const { renderApp } = await import('../client/renderApp');
    renderApp({ loadingElement: null, routesElement: <Page /> });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(recoverableErrors).toEqual([]);
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();

    // No duplicates: React adopted the tags the server put in <head>.
    expect(document.querySelectorAll('title')).toHaveLength(1);
    expect(document.title).toBe('Journal | Ember & Oak');
    expect(document.querySelectorAll('meta[name="description"]')).toHaveLength(1);
    expect(document.querySelectorAll('meta[property="og:title"]')).toHaveLength(1);
    expect(document.head.querySelector('meta[property="og:title"]')).not.toBeNull();
    expect(document.getElementById('root')!.querySelectorAll('title, meta')).toHaveLength(0);

    // The server's DOM was hydrated, not replaced, and useId() values match.
    expect(document.querySelector('main')).toBe(serverMain);
    for (const label of document.querySelectorAll('label')) {
      expect(document.getElementById(label.htmlFor)).not.toBeNull();
    }
  });
});
