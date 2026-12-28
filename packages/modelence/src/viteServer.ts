import {
  createServer,
  defineConfig,
  ViteDevServer,
  loadConfigFromFile,
  UserConfig,
  mergeConfig,
  Plugin,
  PluginOption,
} from 'vite';
import reactPlugin from '@vitejs/plugin-react';
import path from 'path';
import fs from 'fs';
import express from 'express';
import { isbot } from 'isbot';
import type { AppServer, AppServerInitOptions, ExpressMiddleware } from './types';
import { escapeJsonForScript } from './ssr/escapeJsonForScript';
import { injectAppHeadTags, injectIntoHead } from './ssr/headTags';

const CLIENT_BUILD_DIR = './.modelence/build/client'.replace(/\\/g, '/');
const SSR_BUILD_DIR = './.modelence/build/ssr'.replace(/\\/g, '/');
// Resolved relative to Vite's `root` (./src/client).
const SSR_ENTRY_VIRTUAL_PATH = '/index.tsx';
// Quoted values may contain ">" or text that looks like another attribute.
// Keep the opening tag intact for hydration and inspect its attributes separately.
const EMPTY_DIV = /(<div(?=\s)(?:[^"'<>]|"[^"]*"|'[^']*')*>)\s*<\/div\s*>/gi;
const ATTRIBUTE = /\s([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function hasRootId(openTag: string): boolean {
  for (const [, name, doubleQuoted, singleQuoted, unquoted] of openTag.matchAll(ATTRIBUTE)) {
    // HTML attribute names are case insensitive. The id value is case sensitive.
    if (name.toLowerCase() === 'id') {
      return (doubleQuoted ?? singleQuoted ?? unquoted) === 'root';
    }
  }
  return false;
}

// Configuring `server.fs.deny` overrides Vite's built-in defaults instead of
// appending to them, so keep Vite's defaults alongside Modelence's sensitive paths.
const VITE_DEFAULT_FS_DENY = ['.env', '.env.*', '*.{crt,pem}', '**/.git/**'];

function getModelenceFsDeny(appDir: string): string[] {
  const serverDir = path.resolve(appDir, 'src/server').replace(/\\/g, '/');
  return [
    ...VITE_DEFAULT_FS_DENY,
    '.modelence.env',
    '.modelence.*.env',
    '.modelence.env.*',
    '**/.modelence/**',
    `${serverDir}/**`,
  ];
}

class ViteServer implements AppServer {
  private viteServer?: ViteDevServer;
  private config?: UserConfig;
  private ssrEnabled = false;
  private ssrTransportInstalled = false;
  private prodEntryLoaded = false;
  // Manifest and template are immutable after build; cache to avoid sync fs
  // reads per request. Dev mode recomputes because HMR can shift the graph.
  private prodCssAssetsCache?: import('./ssr/collectCss').CssAssets;
  private prodTemplateCache?: string;

  enableSsr() {
    this.ssrEnabled = true;
  }

  async init({ httpServer }: AppServerInitOptions) {
    this.config = await getConfig(this.isDev() ? httpServer : undefined, { ssr: this.ssrEnabled });
    if (this.isDev()) {
      console.log('Starting Vite dev server...');
      this.viteServer = await createServer(this.config);
    } else if (this.ssrEnabled) {
      // `postBuildCommand` skips the Vite SSR build, so check upfront instead
      // of crashing on the first document request with a "Cannot find module".
      const ssrEntryPath = path.resolve(process.cwd(), SSR_BUILD_DIR, 'index.mjs');
      if (!fs.existsSync(ssrEntryPath)) {
        throw new Error(
          `Modelence: SSR is enabled (startApp({ ssr: true })) but the SSR ` +
            `bundle is missing at ${ssrEntryPath}.\n\n` +
            `This usually means \`postBuildCommand\` is set in modelence.config.ts, ` +
            `which replaces the default Vite client build (and the SSR build along ` +
            `with it). Either:\n` +
            `  • remove \`postBuildCommand\` so Modelence builds the SSR bundle, or\n` +
            `  • remove \`ssr: true\` from startApp() if your custom toolchain ` +
            `handles SSR itself.`
        );
      }
    }

    if (this.ssrEnabled && !this.ssrTransportInstalled) {
      const { installSsrCallMethodTransport } = await import('./ssr/transport');
      installSsrCallMethodTransport();
      this.ssrTransportInstalled = true;
    }
  }

  middlewares(): ExpressMiddleware[] {
    if (this.isDev()) {
      return (this.viteServer?.middlewares ?? []) as ExpressMiddleware[];
    }

    // `index: false` stops express.static from auto-serving `index.html`
    // for `/`, which would shadow the SSR handler. Asset requests still serve.
    const staticOptions = this.ssrEnabled ? { index: false } : undefined;
    const staticFolders = [express.static(CLIENT_BUILD_DIR, staticOptions)];
    if (this.config?.publicDir) {
      staticFolders.push(express.static(this.config.publicDir, staticOptions));
    }
    return staticFolders;
  }

  async handler(req: express.Request, res: express.Response) {
    if (this.ssrEnabled && isDocumentRequest(req)) {
      // Skip the SSR pipeline for HEAD — Node strips the body anyway.
      if (req.method === 'HEAD') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).end();
        return;
      }

      try {
        await this.handleSsr(req, res);
      } catch (error) {
        // Client closed the connection mid-stream (or before pipe finished);
        // settling pipe() cleanly should not flood production logs with render errors.
        if (error instanceof Error && error.name === 'SsrClientDisconnectedError') {
          if (res.headersSent && !res.writableEnded) {
            res.end();
          }
          return;
        }
        if (this.isDev() && this.viteServer && error instanceof Error) {
          this.viteServer.ssrFixStacktrace(error);
        }
        console.error('SSR render error:', {
          url: req.originalUrl,
          method: req.method,
          userAgent: req.get('user-agent'),
          error,
        });
        // Mid-stream: can't recover; terminate with a truncated page.
        if (res.headersSent) {
          res.end();
          return;
        }
        this.serveStaticShell(res);
      }
      return;
    }

    if (this.ssrEnabled) {
      // The same URL can be a page for another Accept header (see isDocumentRequest).
      res.vary('Accept');
      res.status(404).end();
      return;
    }

    this.serveStaticShell(res);
  }

  private async handleSsr(req: express.Request, res: express.Response) {
    // `pipe()` handles disconnects once it starts; this covers the wait before it.
    const disconnect = new AbortController();
    res.once('close', () => disconnect.abort());

    const template = await this.getTemplate(req.originalUrl);
    const snapshot = await this.captureSsrSnapshot();
    if (!snapshot) {
      throw new Error(
        'Modelence SSR is enabled but no SSR snapshot was captured. ' +
          "Make sure 'src/client/index.tsx' calls renderApp(...) from 'modelence/client'."
      );
    }

    // Lazy: keep react-dom/server off the boot path for non-SSR requests.
    const [{ renderSsrTreeStream }, { getCallContext }, cssModule] = await Promise.all([
      import('./ssr/render'),
      import('./app/server'),
      import('./ssr/collectCss'),
    ]);

    const callContext = await getCallContext(req, res);

    const cssAssets = this.collectCssAssets(cssModule);

    // 103 Early Hints so the browser prefetches CSS during render. No-op on
    // older Node / proxies that strip 1xx.
    sendEarlyHints(res, cssModule.buildEarlyHintsLink(cssAssets));

    const { sessionState, pipe, getQueryState } = await renderSsrTreeStream({
      callContext,
      loadingElement: snapshot.loadingElement,
      routesElement: snapshot.routesElement,
      router: snapshot.router,
      location: req.originalUrl,
      // Bots read the whole response anyway: wait (up to a limit) for every
      // Suspense boundary so head tags rendered from loaded data reach <head>.
      waitForAll: isbot(req.get('user-agent')),
      signal: disconnect.signal,
    });

    const {
      prelude: rawPrelude,
      rootOpenTag,
      epilogue: rawEpilogue,
    } = splitTemplateAtRoot(template);
    const prelude = injectIntoHead(rawPrelude, cssModule.renderStylesheetLinks(cssAssets));

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.status(200);

    await pipe(res as unknown as import('node:stream').Writable, {
      // <head> is held back until React's hoisted tags are known.
      onPreamble: (preambleHtml) => {
        res.write(injectAppHeadTags(prelude, preambleHtml));
        res.write(
          `<script id="__MODELENCE_STATE__" type="application/json">${escapeJsonForScript(
            sessionState
          )}</script>`
        );
        res.write(rootOpenTag);
      },
    });

    res.write('</div>');
    res.write(
      `<script id="__MODELENCE_QUERY_STATE__" type="application/json">${escapeJsonForScript(
        getQueryState()
      )}</script>`
    );
    res.end(rawEpilogue);
  }

  private collectCssAssets(
    cssModule: typeof import('./ssr/collectCss')
  ): import('./ssr/collectCss').CssAssets {
    if (this.isDev()) {
      if (!this.viteServer) {
        return { hrefs: [], source: 'dev' };
      }
      return cssModule.collectDevCssAssets(this.viteServer, SSR_ENTRY_VIRTUAL_PATH);
    }

    if (!this.prodCssAssetsCache) {
      this.prodCssAssetsCache = cssModule.loadProdCssAssets(CLIENT_BUILD_DIR);
    }
    return this.prodCssAssetsCache;
  }

  private async getTemplate(url: string): Promise<string> {
    if (this.isDev()) {
      const templatePath = path.resolve(process.cwd(), 'src/client/index.html');
      let template = fs.readFileSync(templatePath, 'utf-8');
      if (this.viteServer) {
        template = await this.viteServer.transformIndexHtml(url, template);
      }
      return template;
    }

    if (!this.prodTemplateCache) {
      const templatePath = path.resolve(process.cwd(), CLIENT_BUILD_DIR, 'index.html');
      this.prodTemplateCache = fs.readFileSync(templatePath, 'utf-8');
    }
    return this.prodTemplateCache;
  }

  private async captureSsrSnapshot(): Promise<
    import('./client/renderApp').RenderAppOptions | null
  > {
    // Evaluating the entry runs `renderApp(...)`, which stores the snapshot
    // on globalThis. Read it immediately after evaluation.
    const { _getSsrSnapshot } = await import('./client/renderApp');

    if (this.isDev()) {
      // Re-evaluate per request so HMR edits apply.
      if (!this.viteServer) {
        throw new Error('Vite dev server not initialized');
      }
      await this.viteServer.ssrLoadModule(SSR_ENTRY_VIRTUAL_PATH);
      return _getSsrSnapshot();
    }

    if (!this.prodEntryLoaded) {
      await import(path.resolve(process.cwd(), SSR_BUILD_DIR, 'index.mjs'));
      this.prodEntryLoaded = true;
    }
    return _getSsrSnapshot();
  }

  private serveStaticShell(res: express.Response) {
    if (this.isDev()) {
      try {
        // Prevent browser from caching the HTML entrypoint in dev mode.
        // Vite's transformMiddleware uses no-cache + ETag for .ts/.tsx modules,
        // which revalidates correctly. But the HTML served by Express's sendFile
        // can be cached by the browser (e.g. bfcache on back/forward navigation).
        // Without HMR WebSocket, stale HTML leads to dynamic import() URLs that
        // reference modules the current Vite instance doesn't recognize.
        res.setHeader('Cache-Control', 'no-store');
        res.sendFile('index.html', { root: './src/client' });
      } catch (e) {
        console.error('Error serving index.html:', e);
        res.status(500).send('Internal Server Error');
      }
    } else {
      res.sendFile('index.html', { root: CLIENT_BUILD_DIR });
    }
  }

  private isDev() {
    return process.env.NODE_ENV !== 'production';
  }
}

function isDocumentRequest(req: express.Request): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return false;
  }

  // A more specific exclusion (text/html;q=0) wins over a wildcard.
  if (!req.accepts('text/html')) {
    return false;
  }

  const pathname = (req.path ?? req.url ?? '').split('?')[0];

  if (pathname.startsWith('/api/')) {
    return false;
  }

  // Non-HTML extensions: favicons, sourcemaps, asset probes. A page URL can end like one
  // (/users/john.doe), but browsers name text/html for a page and not for an asset.
  const lastSegment = pathname.split('/').pop() ?? '';
  const dotIndex = lastSegment.lastIndexOf('.');
  if (dotIndex > 0) {
    const ext = lastSegment.slice(dotIndex).toLowerCase();
    const namesHtml = /(?:^|,)\s*text\/html\s*(?:[;,]|$)/i.test(req.get('accept') ?? '');
    if (ext !== '.html' && ext !== '.htm' && !namesHtml) {
      return false;
    }
  }

  return true;
}

/** @internal Exported for testing. */
export function splitTemplateAtRoot(template: string): {
  prelude: string;
  rootOpenTag: string;
  epilogue: string;
} {
  for (const match of template.matchAll(EMPTY_DIV)) {
    const rootOpenTag = match[1];
    if (hasRootId(rootOpenTag)) {
      return {
        prelude: template.slice(0, match.index),
        rootOpenTag,
        epilogue: template.slice(match.index + match[0].length),
      };
    }
  }
  throw new Error('SSR template is missing the expected `<div id="root"></div>` placeholder.');
}

type EarlyHintsCapable = {
  writeEarlyHints?: (hints: { link?: string | string[] }) => void;
};

// 103 Early Hints (Node 18.11+); no-op when unsupported or proxies strip 1xx.
function sendEarlyHints(res: express.Response, links: string[]) {
  if (links.length === 0) {
    return;
  }
  const target = res as unknown as EarlyHintsCapable;
  if (typeof target.writeEarlyHints !== 'function') {
    return;
  }
  try {
    target.writeEarlyHints({ link: links });
  } catch (error) {
    // Best-effort: some proxies reject 1xx after headers are touched.
    if (process.env.NODE_ENV !== 'production') {
      console.warn('Modelence SSR: writeEarlyHints failed', error);
    }
  }
}

async function loadUserViteConfig() {
  const appDir = process.cwd();

  try {
    const result = await loadConfigFromFile(
      { command: 'serve', mode: 'development' },
      undefined,
      appDir
    );
    return result?.config || {};
  } catch (error) {
    console.warn(`Could not load vite config:`, error);
    return {};
  }
}

function safelyMergeConfig(baseConfig: UserConfig, userConfig: UserConfig) {
  const mergedConfig = mergeConfig(baseConfig, userConfig);

  // Deduplicate plugins by name, keeping user plugins over framework plugins.
  // mergeConfig appends the user's plugins after the framework's, so the last
  // plugin with a given name is the user's: walk from the end and keep that one.
  if (mergedConfig.plugins && Array.isArray(mergedConfig.plugins)) {
    const seenPlugins = new Set<string>();
    mergedConfig.plugins = mergedConfig.plugins
      .flat()
      .reverse()
      .filter((plugin: PluginOption) => {
        if (!plugin || typeof plugin !== 'object' || Array.isArray(plugin)) {
          return true;
        }
        // Nameless entries, including async plugins (a Promise<Plugin>), can't be
        // deduplicated by name, so keep them rather than dropping them.
        const pluginName = (plugin as Plugin).name;
        if (!pluginName) {
          return true;
        }
        if (seenPlugins.has(pluginName)) {
          return false;
        }
        seenPlugins.add(pluginName);
        return true;
      })
      .reverse(); // Back to the original order
  }

  const baseDeny = baseConfig.server?.fs?.deny ?? [];
  if (baseDeny.length > 0) {
    const existingDeny = mergedConfig.server?.fs?.deny ?? [];
    mergedConfig.server = {
      ...mergedConfig.server,
      fs: {
        ...mergedConfig.server?.fs,
        deny: Array.from(new Set([...baseDeny, ...existingDeny])),
      },
    };
  }

  return mergedConfig;
}

async function getConfig(httpServer?: import('http').Server, options: { ssr?: boolean } = {}) {
  const appDir = process.cwd();
  const userConfig = await loadUserViteConfig();

  const eslintConfigFile = [
    '.eslintrc.js',
    '.eslintrc.json',
    '.eslintrc',
    'eslint.config.js',
    '.eslintrc.yml',
    '.eslintrc.yaml',
  ].find((file) => fs.existsSync(path.join(appDir, file)));

  const plugins = [reactPlugin(), modelenceAssetPlugin()];

  if (eslintConfigFile) {
    const eslintPlugin = (await import('vite-plugin-eslint')).default;
    plugins.push(
      eslintPlugin({
        failOnError: false,
        include: ['src/**/*.js', 'src/**/*.jsx', 'src/**/*.ts', 'src/**/*.tsx'],
        cwd: appDir,
        overrideConfigFile: path.resolve(appDir, eslintConfigFile),
      })
    );
  }

  const baseConfig = defineConfig({
    plugins,
    build: {
      outDir: CLIENT_BUILD_DIR,
      emptyOutDir: true,
    },
    server: {
      middlewareMode: true,
      hmr: httpServer ? { server: httpServer } : undefined,
      fs: {
        deny: getModelenceFsDeny(appDir),
      },
    },
    appType: options.ssr ? 'custom' : 'spa',
    root: './src/client',
    resolve: {
      alias: {
        '@': path.resolve(appDir, 'src').replace(/\\/g, '/'),
      },
    },
  });

  return safelyMergeConfig(baseConfig, userConfig);
}

function modelenceAssetPlugin(): Plugin {
  return {
    name: 'modelence-asset-handler',
    async transform(code: string, id: string) {
      const assetRegex = /\.(png|jpe?g|gif|svg|mpwebm|ogg|mp3|wav|flac|aac)$/;
      if (assetRegex.test(id)) {
        if (process.env.NODE_ENV === 'development') {
          return code;
        }
        // TODO: Upload to CDN
        // return `export default "${cdnUrl}"`;
        return code;
      }
    },
  };
}

export const viteServer = new ViteServer();
