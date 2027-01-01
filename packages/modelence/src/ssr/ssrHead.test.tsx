import { describe, test, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { Writable } from 'node:stream';
import React from 'react';
import { QueryClient } from '@tanstack/react-query';
import type { Request, Response } from 'express';

// End-to-end through ViteServer.handler (production mode): routing, bot
// detection, head assembly and streaming. Only the app runtime around the
// render is stubbed: session, call context and providers.
vi.doMock('./callInProcess', () => ({
  callInProcessMethod: vi.fn(async () => ({ user: null, configs: {} })),
}));
vi.doMock('../app/server', () => ({
  getCallContext: vi.fn(async () => ({})),
}));
const Passthrough = ({ children }: { children: React.ReactNode }) => <>{children}</>;
vi.doMock('../client/AppProvider', () => ({ AppProvider: Passthrough }));
vi.doMock('../client', () => ({ AppProvider: Passthrough }));
vi.doMock('../client/queryProvider', () => ({
  ModelenceQueryProvider: Passthrough,
  _setSsrQueryClientResolver: vi.fn(),
}));
vi.doMock('../client/session', () => ({
  _parseSessionUser: (u: unknown) => u,
  _setSsrSessionResolver: vi.fn(),
}));
vi.doMock('../config/client', () => ({ _setSsrConfigResolver: vi.fn() }));

const { viteServer } = await import('../viteServer');
const { renderApp } = await import('../client/renderApp');
const { WAIT_FOR_ALL_TIMEOUT_MS } = await import('./render');

const TEMPLATE =
  '<!doctype html><html><head><meta charset="UTF-8" /><title>My App</title>' +
  '<script type="module" src="/assets/index.js"></script></head>' +
  '<body><div id="root"></div></body></html>';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const BOT_UA = 'WhatsApp/2.23.20.0';

// A post whose data loads inside <Suspense>; the test decides when it arrives.
let postData: { title: string } | null = null;
let postPromise: Promise<void> | null = null;
let releasePost: () => void = () => undefined;
function Post() {
  if (!postData) {
    postPromise ??= new Promise<void>((resolve) => {
      releasePost = () => {
        postData = { title: 'How to roast coffee' };
        resolve();
      };
    });
    throw postPromise;
  }
  return (
    <article>
      <title>{`${postData.title} | Blog`}</title>
      <meta property="og:title" content={postData.title} />
      <p>post body</p>
    </article>
  );
}

function Page({ title, ogTitle, path }: { title: string; ogTitle: string; path: string }) {
  return (
    <main>
      <title>{title}</title>
      <meta name="description" content={`${ogTitle} page`} />
      <meta property="og:title" content={ogTitle} />
      <meta property="og:url" content={`https://example.com${path}`} />
      <h1>{ogTitle}</h1>
    </main>
  );
}

// Never resolves on the server, like a modelenceLiveQuery.
const never = new Promise<never>(() => undefined);
function LiveData(): React.ReactNode {
  throw never;
}

const LocationContext = React.createContext('/');
function Routes() {
  const location = React.useContext(LocationContext);
  if (location === '/journal') {
    return <Page title="Journal | Ember & Oak" ogTitle="Journal" path="/journal" />;
  }
  if (location === '/about') {
    return <Page title="About | Ember & Oak" ogTitle="About" path="/about" />;
  }
  if (location === '/live') {
    return (
      <main>
        <title>Live scores</title>
        <React.Suspense fallback={<span>loading</span>}>
          <LiveData />
        </React.Suspense>
      </main>
    );
  }
  return (
    <main>
      <h1>Blog</h1>
      <React.Suspense fallback={<span>loading</span>}>
        <Post />
      </React.Suspense>
    </main>
  );
}

type TestServer = {
  enableSsr(): void;
  handler(req: Request, res: Response): Promise<void>;
  getTemplate(url: string): Promise<string>;
};
const server = new (viteServer.constructor as new () => TestServer)();
server.enableSsr();
// Production mode, which reads these from the build output once; seed them
// instead. (Not via NODE_ENV: that would load React's production build next
// to the development one already in use.)
Object.assign(server, {
  isDev: () => false,
  prodTemplateCache: TEMPLATE,
  prodCssAssetsCache: { hrefs: [], source: 'prod' },
  prodEntryLoaded: true,
});

function makeResponse() {
  const chunks: string[] = [];
  const res = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  }) as Writable & Record<string, unknown>;
  Object.assign(res, {
    headersSent: false,
    setHeader: vi.fn(),
    status: vi.fn(() => res),
    sendFile: vi.fn(),
  });
  return { res: res as unknown as Response, html: () => chunks.join(''), chunks };
}

function get(path: string, userAgent: string) {
  const headers: Record<string, string> = { accept: 'text/html', 'user-agent': userAgent };
  const req = {
    method: 'GET',
    path,
    url: path,
    originalUrl: path,
    get: (name: string) => headers[name.toLowerCase()],
    accepts: (type: string) => (type === 'text/html' ? type : false),
  } as unknown as Request;
  const response = makeResponse();
  const done = server.handler(req, response.res);
  return { ...response, done };
}

// Not vi.waitFor(): it advances fake timers while polling.
async function waitTimerStarted() {
  while (vi.getTimerCount() === 0) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const headOf = (html: string) => html.slice(0, html.indexOf('</head>'));
const rootOf = (html: string) => html.slice(html.indexOf('<div id="root">'));

describe('SSR head tags (through the request handler)', () => {
  beforeAll(() => {
    // Server-side renderApp() records the app for the SSR runtime.
    renderApp({
      loadingElement: null,
      routesElement: <Routes />,
      router: ({ children, location }) => (
        <LocationContext.Provider value={location ?? '/'}>{children}</LocationContext.Provider>
      ),
    });
  });

  beforeEach(() => {
    postData = null;
    postPromise = null;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test.each([
    ['/journal', 'Journal | Ember &amp; Oak', 'Journal'],
    ['/about', 'About | Ember &amp; Oak', 'About'],
  ])('puts the tags of %s in <head> of the raw response', async (path, title, ogTitle) => {
    const { html, done } = get(path, BROWSER_UA);
    await done;

    const head = headOf(html());
    expect(head).toContain(`<title>${title}</title>`);
    expect(head).toContain(`<meta property="og:title" content="${ogTitle}"/>`);
    expect(head).toContain(`<meta property="og:url" content="https://example.com${path}"/>`);
    // One title: the template's default is dropped.
    expect(head.match(/<title>/g)).toHaveLength(1);
    expect(head).not.toContain('My App');
    // Nothing left behind in #root, and no marker leaks out.
    expect(rootOf(html())).not.toMatch(/<title|<meta/);
    expect(html()).not.toContain('__modelence_shell_start__');
  });

  test('a bot gets the title rendered inside Suspense in <head>', async () => {
    const { html, done } = get('/blog', BOT_UA);

    // Bots wait for every boundary: nothing is sent while data is loading.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(html()).toBe('');

    releasePost();
    await done;

    const head = headOf(html());
    expect(head).toContain('<title>How to roast coffee | Blog</title>');
    expect(head).toContain('<meta property="og:title" content="How to roast coffee"/>');
    expect(head).not.toContain('My App');
    expect(rootOf(html())).toContain('<p>post body</p>');
    expect(rootOf(html())).not.toContain('loading');
  });

  test('a bot gets what is ready when a boundary never resolves', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { res, html, done } = get('/live', BOT_UA);

    // The limit starts counting once the shell is ready.
    await waitTimerStarted();
    await vi.advanceTimersByTimeAsync(WAIT_FOR_ALL_TIMEOUT_MS - 1);
    expect(html()).toBe('');

    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await vi.waitFor(() => expect(rootOf(html())).toContain('<span>loading</span>'));
    expect(headOf(html())).toContain('<title>Live scores</title>');

    res.destroy();
    await done;
  });

  test('stops rendering when a bot disconnects during the wait', async () => {
    const clearQueryClient = vi.spyOn(QueryClient.prototype, 'clear');
    const logError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { res, html, done } = get('/live', BOT_UA);

    await waitTimerStarted();
    expect(clearQueryClient).not.toHaveBeenCalled();
    res.destroy();
    // Settles without the time limit being reached.
    await done;

    expect(html()).toBe('');
    expect(clearQueryClient).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    // A disconnect is not logged as a render error, nor answered.
    expect(logError).not.toHaveBeenCalled();
    expect(res.sendFile).not.toHaveBeenCalled();
  });

  test('does not render when the client disconnects while the app is loading', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let finishLoading: (template: string) => void = () => undefined;
    vi.spyOn(server, 'getTemplate').mockReturnValueOnce(
      new Promise((resolve) => (finishLoading = resolve))
    );
    const { res, html, done } = get('/live', BOT_UA);

    const closed = new Promise<void>((resolve) => res.once('close', () => resolve()));
    res.destroy();
    await closed;
    finishLoading(TEMPLATE);
    // Would hang on the faked time limit if the disconnect were missed.
    await done;

    expect(html()).toBe('');
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a browser still gets a streamed response', async () => {
    const { html, chunks, done } = get('/blog', BROWSER_UA);

    // The shell, with the fallback, is sent before the data arrives.
    await vi.waitFor(() => expect(html()).toContain('<span>loading</span>'));
    expect(html()).not.toContain('post body');
    expect(headOf(html())).toContain('<title>My App</title>');
    const chunksBeforeData = chunks.length;

    releasePost();
    await done;

    // The rest arrives later, in further chunks.
    expect(chunks.length).toBeGreaterThan(chunksBeforeData);
    expect(rootOf(html())).toContain('<p>post body</p>');
  });
});
