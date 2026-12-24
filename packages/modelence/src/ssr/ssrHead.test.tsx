import { describe, test, expect, vi, beforeAll, beforeEach } from 'vitest';
import { Writable } from 'node:stream';
import React from 'react';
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
vi.doMock('../client/queryProvider', () => ({ ModelenceQueryProvider: Passthrough }));
vi.doMock('../client/session', () => ({
  _parseSessionUser: (u: unknown) => u,
  _setSsrSessionResolver: vi.fn(),
}));
vi.doMock('../config/client', () => ({ _setSsrConfigResolver: vi.fn() }));

const { viteServer } = await import('../viteServer');
const { renderApp } = await import('../client/renderApp');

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

const LocationContext = React.createContext('/');
function Routes() {
  const location = React.useContext(LocationContext);
  if (location === '/journal') {
    return <Page title="Journal | Ember & Oak" ogTitle="Journal" path="/journal" />;
  }
  if (location === '/about') {
    return <Page title="About | Ember & Oak" ogTitle="About" path="/about" />;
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
