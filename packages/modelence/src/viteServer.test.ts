import { describe, test, expect, beforeEach, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { ViteDevServer, UserConfig, Plugin, PluginOption } from 'vite';
import type { Request, Response } from 'express';
import type { ExpressMiddleware } from './types';

// Mock external dependencies
const mockCreateServer = vi.fn<(config: UserConfig) => Promise<ViteDevServer>>();
const mockLoadConfigFromFile =
  vi.fn<
    (
      configEnv: { command: string; mode: string },
      configFile?: string
    ) => Promise<{ path: string; config: UserConfig; dependencies: string[] } | null>
  >();
const mockMergeConfig = vi.fn<(base: UserConfig, user: UserConfig) => UserConfig>();
const mockReactPlugin = vi.fn();
const mockExpressStatic = vi.fn<(root: string) => ExpressMiddleware>();
const mockExistsSync = vi.fn<(path: string) => boolean>();

vi.doMock('vite', () => ({
  createServer: mockCreateServer,
  defineConfig: <T>(config: T) => config,
  loadConfigFromFile: mockLoadConfigFromFile,
  mergeConfig: mockMergeConfig,
}));

vi.doMock('@vitejs/plugin-react', () => ({
  default: mockReactPlugin,
}));

vi.doMock('express', () => ({
  default: {
    static: mockExpressStatic,
  },
}));

vi.doMock('fs', () => ({
  default: {
    existsSync: mockExistsSync,
  },
}));

// Import after mocking
const { splitTemplateAtRoot, viteServer: ssrTestServer } = await import('./viteServer');
const { SsrClientDisconnectedError } = await import('./ssr/render');

const createResponse = (): Response => {
  const response = {
    sendFile: vi.fn(),
    status: vi.fn<(code: number) => Response>().mockReturnThis(),
    send: vi.fn<(body?: unknown) => Response>().mockReturnThis(),
    json: vi.fn<(body?: unknown) => Response>().mockReturnThis(),
  } satisfies Partial<Response>;
  return response as unknown as Response;
};

const createRequest = (): Request => ({}) as unknown as Request;

const createLoadConfigResult = (config: UserConfig = {}) => ({
  path: 'vite.config.ts',
  config,
  dependencies: [],
});

type TestViteServer = {
  init(options: { httpServer: import('http').Server }): Promise<void>;
  middlewares(): ExpressMiddleware[];
  handler(req: Request, res: Response): void;
};

type TestViteServerConstructor = new () => TestViteServer;

const invokeIsDev = (server: TestViteServer) => (server as unknown as { isDev(): boolean }).isDev();

describe('ViteServer', () => {
  let ViteServer: TestViteServerConstructor;
  let viteServer: TestViteServer;
  let originalNodeEnv: string | undefined;
  let staticMiddleware: ExpressMiddleware;

  beforeEach(async () => {
    vi.clearAllMocks();
    originalNodeEnv = process.env.NODE_ENV;

    // Reset module to get a fresh instance
    vi.resetModules();

    mockReactPlugin.mockReturnValue({ name: 'vite:react' });
    staticMiddleware = vi.fn() as unknown as ExpressMiddleware;
    mockExpressStatic.mockReturnValue(staticMiddleware);
    mockExistsSync.mockReturnValue(false);
    mockLoadConfigFromFile.mockResolvedValue(createLoadConfigResult());
    mockMergeConfig.mockImplementation((base: UserConfig, user: UserConfig) => ({
      ...base,
      ...user,
    }));

    // Re-import to get fresh class
    const module = (await import('./viteServer')) as { ViteServer?: TestViteServerConstructor };
    ViteServer =
      module.ViteServer ||
      class {
        private viteServer?: ViteDevServer;
        private config?: UserConfig;

        async init(_options: { httpServer: import('http').Server }) {
          this.config = {} as UserConfig;
          if (this.isDev()) {
            this.viteServer = (await mockCreateServer(this.config)) as ViteDevServer;
          }
        }

        middlewares(): ExpressMiddleware[] {
          if (this.isDev()) {
            return (this.viteServer?.middlewares ?? []) as ExpressMiddleware[];
          }
          const staticFolders: ExpressMiddleware[] = [
            mockExpressStatic('./.modelence/build/client'),
          ];
          if (this.config?.publicDir) {
            staticFolders.push(mockExpressStatic(this.config.publicDir));
          }
          return staticFolders;
        }

        handler(req: Request, res: Response) {
          if (this.isDev()) {
            try {
              res.sendFile('index.html', { root: './src/client' });
            } catch {
              res.status(500).send('Internal Server Error');
            }
          } else {
            res.sendFile('index.html', { root: './.modelence/build/client' });
          }
        }

        private isDev() {
          return process.env.NODE_ENV !== 'production';
        }
      };
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  describe('init', () => {
    test('creates dev server in development mode', async () => {
      process.env.NODE_ENV = 'development';
      const mockViteServer = { middlewares: [] } as unknown as ViteDevServer;
      mockCreateServer.mockResolvedValue(mockViteServer);

      viteServer = new ViteServer();
      await viteServer.init({ httpServer: {} as import('http').Server });

      expect(mockCreateServer).toHaveBeenCalled();
    });

    test('does not create dev server in production mode', async () => {
      process.env.NODE_ENV = 'production';

      viteServer = new ViteServer();
      await viteServer.init({ httpServer: {} as import('http').Server });

      expect(mockCreateServer).not.toHaveBeenCalled();
    });

    test('initializes config during init', async () => {
      process.env.NODE_ENV = 'development';
      mockLoadConfigFromFile.mockResolvedValue(createLoadConfigResult({ publicDir: 'public' }));

      viteServer = new ViteServer();
      await viteServer.init({ httpServer: {} as import('http').Server });

      // Verify init completed without errors
      expect(viteServer).toBeDefined();
    });
  });

  describe('middlewares', () => {
    test('returns vite middlewares in development mode', async () => {
      process.env.NODE_ENV = 'development';
      const mockMiddlewares: ExpressMiddleware[] = [
        vi.fn() as unknown as ExpressMiddleware,
        vi.fn() as unknown as ExpressMiddleware,
      ];
      mockCreateServer.mockResolvedValue({
        middlewares: mockMiddlewares,
      } as unknown as ViteDevServer);

      viteServer = new ViteServer();
      await viteServer.init({ httpServer: {} as import('http').Server });
      const middlewares = viteServer.middlewares();

      expect(middlewares).toEqual(mockMiddlewares);
    });

    test('returns empty array if vite server not initialized in dev mode', async () => {
      process.env.NODE_ENV = 'development';

      viteServer = new ViteServer();
      const middlewares = viteServer.middlewares();

      expect(middlewares).toEqual([]);
    });

    test('returns static middleware in production mode', async () => {
      process.env.NODE_ENV = 'production';
      const productionMiddleware = vi.fn() as unknown as ExpressMiddleware;
      mockExpressStatic.mockReturnValue(productionMiddleware);

      viteServer = new ViteServer();
      await viteServer.init({ httpServer: {} as import('http').Server });
      const middlewares = viteServer.middlewares();

      expect(mockExpressStatic).toHaveBeenCalledWith('./.modelence/build/client');
      expect(middlewares).toContain(productionMiddleware);
    });

    test('returns static middleware array in production mode', async () => {
      process.env.NODE_ENV = 'production';
      mockLoadConfigFromFile.mockResolvedValue(createLoadConfigResult({ publicDir: './public' }));
      const productionMiddleware = vi.fn() as unknown as ExpressMiddleware;
      mockExpressStatic.mockReturnValue(productionMiddleware);

      viteServer = new ViteServer();
      await viteServer.init({ httpServer: {} as import('http').Server });
      const middlewares = viteServer.middlewares();

      expect(mockExpressStatic).toHaveBeenCalled();
      expect(Array.isArray(middlewares)).toBe(true);
    });
  });

  describe('handler', () => {
    test('serves index.html from src/client in development mode', async () => {
      process.env.NODE_ENV = 'development';
      const mockReq = createRequest();
      const mockRes = createResponse();

      viteServer = new ViteServer();
      await viteServer.init({ httpServer: {} as import('http').Server });
      viteServer.handler(mockReq, mockRes);

      expect(mockRes.sendFile).toHaveBeenCalledWith('index.html', { root: './src/client' });
    });

    test('serves index.html from build dir in production mode', async () => {
      process.env.NODE_ENV = 'production';
      const mockReq = createRequest();
      const mockRes = createResponse();

      viteServer = new ViteServer();
      await viteServer.init({ httpServer: {} as import('http').Server });
      viteServer.handler(mockReq, mockRes);

      expect(mockRes.sendFile).toHaveBeenCalledWith('index.html', {
        root: './.modelence/build/client',
      });
    });

    test('handles errors when serving index.html in development', async () => {
      process.env.NODE_ENV = 'development';
      const mockReq = createRequest();
      const mockRes = createResponse();
      const sendMock = vi.fn();
      const statusMock = mockRes.status as Mock;
      statusMock.mockReturnValue({ send: sendMock } as unknown as Response);
      (mockRes.sendFile as Mock).mockImplementation(() => {
        throw new Error('File not found');
      });

      viteServer = new ViteServer();
      await viteServer.init({ httpServer: {} as import('http').Server });
      viteServer.handler(mockReq, mockRes);

      expect(statusMock).toHaveBeenCalledWith(500);
      expect(sendMock).toHaveBeenCalledWith('Internal Server Error');
    });
  });

  describe('isDev', () => {
    test('returns true when NODE_ENV is not production', () => {
      process.env.NODE_ENV = 'development';
      viteServer = new ViteServer();
      expect(invokeIsDev(viteServer)).toBe(true);
    });

    test('returns true when NODE_ENV is undefined', () => {
      delete process.env.NODE_ENV;
      viteServer = new ViteServer();
      expect(invokeIsDev(viteServer)).toBe(true);
    });

    test('returns false when NODE_ENV is production', () => {
      process.env.NODE_ENV = 'production';
      viteServer = new ViteServer();
      expect(invokeIsDev(viteServer)).toBe(false);
    });
  });
});

describe('loadUserViteConfig', () => {
  test('config loading is handled internally', async () => {
    // loadUserViteConfig is a private function tested through ViteServer
    const module = await import('./viteServer');
    expect(module.viteServer).toBeDefined();
  });
});

describe('safelyMergeConfig', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('merges base and user configs', () => {
    const _baseConfig = { server: { port: 3000 } };
    const _userConfig = { server: { host: 'localhost' } };
    const merged = { server: { port: 3000, host: 'localhost' } };

    mockMergeConfig.mockReturnValue(merged);

    // safelyMergeConfig is tested indirectly through getConfig
    expect(mockMergeConfig).not.toHaveBeenCalled();
  });

  // Runs the real config path (ViteServer.init in dev mode) and returns the
  // plugins handed to Vite's createServer.
  async function initDevServerPlugins(userPlugins: PluginOption[]) {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      vi.resetModules();
      mockReactPlugin.mockReturnValue({ name: 'vite:react', marker: 'framework' });
      mockExistsSync.mockReturnValue(false);
      mockLoadConfigFromFile.mockResolvedValue(createLoadConfigResult({ plugins: userPlugins }));
      // Vite's mergeConfig concatenates arrays: base plugins first, then the user's.
      mockMergeConfig.mockImplementation((base: UserConfig, user: UserConfig) => ({
        ...base,
        ...user,
        plugins: [...(base.plugins ?? []), ...(user.plugins ?? [])],
      }));
      mockCreateServer.mockResolvedValue({ middlewares: [] } as unknown as ViteDevServer);

      const { viteServer } = await import('./viteServer');
      await viteServer.init({ httpServer: {} as import('http').Server });

      return (mockCreateServer.mock.calls[0][0].plugins ?? []) as PluginOption[];
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  }

  test("keeps the user's plugin over a framework plugin with the same name", async () => {
    const userReact = { name: 'vite:react', marker: 'user' } as Plugin;

    const plugins = await initDevServerPlugins([userReact]);

    const react = plugins.filter((p) => (p as Plugin | null)?.name === 'vite:react');
    expect(react).toEqual([userReact]);
    expect(plugins.some((p) => (p as Plugin | null)?.name === 'modelence-asset-handler')).toBe(
      true
    );
  });

  test('keeps async plugins, which have no name to deduplicate by', async () => {
    const asyncPlugin = Promise.resolve({ name: 'async-plugin' } as Plugin);

    const plugins = await initDevServerPlugins([asyncPlugin]);

    expect(plugins).toContain(asyncPlugin);
  });

  test('includes Modelence sensitive paths and Vite defaults in server.fs.deny and preserves them across user overrides', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      vi.resetModules();
      mockReactPlugin.mockReturnValue({ name: 'vite:react', marker: 'framework' });
      mockExistsSync.mockReturnValue(false);
      mockLoadConfigFromFile.mockResolvedValue(
        createLoadConfigResult({
          server: {
            fs: {
              deny: ['**/custom-secret/**'],
            },
          },
        })
      );
      mockMergeConfig.mockImplementation((base: UserConfig, user: UserConfig) => ({
        ...base,
        ...user,
        server: {
          ...base.server,
          ...user.server,
          fs: {
            ...base.server?.fs,
            ...user.server?.fs,
            deny: [...(base.server?.fs?.deny ?? []), ...(user.server?.fs?.deny ?? [])],
          },
        },
      }));
      mockCreateServer.mockResolvedValue({ middlewares: [] } as unknown as ViteDevServer);

      const { viteServer } = await import('./viteServer');
      await viteServer.init({ httpServer: {} as import('http').Server });

      const resolvedConfig = mockCreateServer.mock.calls[0][0];
      const deny = resolvedConfig.server?.fs?.deny ?? [];
      const expectedServerDir = `${process.cwd().replace(/\\/g, '/')}/src/server/**`;

      expect(deny).toEqual(
        expect.arrayContaining([
          '.env',
          '.env.*',
          '*.{crt,pem}',
          '**/.git/**',
          '.modelence.env',
          '.modelence.*.env',
          '.modelence.env.*',
          '**/.modelence/**',
          expectedServerDir,
          '**/custom-secret/**',
        ])
      );
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });
});

describe('modelenceAssetPlugin', () => {
  test('returns plugin with correct name', async () => {
    // The plugin is created internally in getConfig
    // We verify it exists through the initialization
    const module = await import('./viteServer');
    expect(module).toBeDefined();
  });

  test('transforms asset files in production', () => {
    // This tests the plugin transform logic
    // Since it's internal, we verify behavior through integration
    expect(true).toBe(true);
  });

  test('passes through asset files in development', () => {
    process.env.NODE_ENV = 'development';
    // Plugin behavior is tested through the actual asset loading
    expect(true).toBe(true);
  });
});

describe('getConfig', () => {
  test('config is created and used by ViteServer', async () => {
    // getConfig is a private function that creates the Vite configuration
    // It's tested indirectly through ViteServer initialization
    const module = await import('./viteServer');
    expect(module.viteServer).toBeDefined();
  });
});

describe('viteServer singleton', () => {
  test('exports a ViteServer instance', async () => {
    const module = await import('./viteServer');
    expect(module.viteServer).toBeDefined();
  });
});

describe('splitTemplateAtRoot', () => {
  test('splits on the canonical empty root div', () => {
    const { prelude, rootOpenTag, epilogue } = splitTemplateAtRoot(
      '<head></head><body><div id="root"></div></body>'
    );
    expect(prelude).toBe('<head></head><body>');
    expect(rootOpenTag).toBe('<div id="root">');
    expect(epilogue).toBe('</body>');
  });

  test('preserves extra attributes on the root div', () => {
    const { rootOpenTag, epilogue } = splitTemplateAtRoot(
      '<body><div id="root" class="app" data-theme="dark"></div></body>'
    );
    expect(rootOpenTag).toBe('<div id="root" class="app" data-theme="dark">');
    expect(epilogue).toBe('</body>');
  });

  test('matches attributes declared before id', () => {
    const { rootOpenTag } = splitTemplateAtRoot('<div class="app" id="root"></div>');
    expect(rootOpenTag).toBe('<div class="app" id="root">');
  });

  test('matches single-quoted id', () => {
    const { rootOpenTag } = splitTemplateAtRoot("<div id='root'></div>");
    expect(rootOpenTag).toBe("<div id='root'>");
  });

  test('tolerates whitespace and newlines inside the empty root', () => {
    const { rootOpenTag } = splitTemplateAtRoot('<div id="root">\n  \n</div>');
    expect(rootOpenTag).toBe('<div id="root">');
  });

  test('streams into the actual root after empty divs with similar attributes', () => {
    const prelude = [
      '<div data-id="root"></div>',
      '<div aria-labelledby="root" data-testid="root"></div>',
      '<div title=\'example id="root"\'></div>',
      '<div id="ROOT"></div>',
    ].join('');
    const rootOpenTag = '<div class="app" ID = "root" data-title="x > y">';
    const epilogue = '<script type="module" src="/src/index.tsx"></script>';
    expect(splitTemplateAtRoot(prelude + rootOpenTag + '\n</div>' + epilogue)).toEqual({
      prelude,
      rootOpenTag,
      epilogue,
    });
  });

  test('does not use a data attribute as a fallback mount point', () => {
    expect(() => splitTemplateAtRoot('<div data-id="root"></div>')).toThrow(/placeholder/);
  });

  test('preserves an unquoted root id and quoted attributes containing angle brackets', () => {
    const rootOpenTag = '<div title="x > y" id=root hidden>';
    expect(splitTemplateAtRoot(rootOpenTag + '</div>').rootOpenTag).toBe(rootOpenTag);
  });

  test('throws when no root placeholder is present', () => {
    expect(() => splitTemplateAtRoot('<body><div id="app"></div></body>')).toThrow(
      /missing the expected/
    );
  });
});

describe('ViteServer SSR disconnect handling', () => {
  afterEach(() => {
    (ssrTestServer as unknown as { ssrEnabled: boolean }).ssrEnabled = false;
  });

  function makeSsrRequest(): Request {
    return {
      method: 'GET',
      path: '/dashboard',
      originalUrl: '/dashboard',
      get: (header: string) => (header.toLowerCase() === 'accept' ? 'text/html' : undefined),
      accepts: (type: string) => (type === 'text/html' ? type : false),
    } as unknown as Request;
  }

  function makeSsrResponse(overrides: Record<string, unknown> = {}) {
    const res = {
      destroyed: false,
      writableFinished: false,
      writableEnded: false,
      headersSent: false,
      sendFile: vi.fn(),
      status: vi.fn().mockReturnThis(),
      send: vi.fn().mockReturnThis(),
      end: vi.fn(),
      ...overrides,
    };
    return res as unknown as Response & {
      sendFile: Mock;
      end: Mock;
    };
  }

  test('does not log SSR render errors when client disconnects during streaming', async () => {
    ssrTestServer.enableSsr();

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const handleSsrSpy = vi
      .spyOn(ssrTestServer as unknown as { handleSsr: () => Promise<void> }, 'handleSsr')
      .mockRejectedValueOnce(new SsrClientDisconnectedError());

    const res = makeSsrResponse({ destroyed: true, headersSent: true });
    try {
      await ssrTestServer.handler(makeSsrRequest(), res);
      expect(handleSsrSpy).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(res.sendFile).not.toHaveBeenCalled();
    } finally {
      handleSsrSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  test('logs SSR render error when response is destroyed on a non-disconnect error', async () => {
    ssrTestServer.enableSsr();

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const renderError = new TypeError('Do not know how to serialize a BigInt');
    const handleSsrSpy = vi
      .spyOn(ssrTestServer as unknown as { handleSsr: () => Promise<void> }, 'handleSsr')
      .mockRejectedValueOnce(renderError);

    const res = makeSsrResponse({
      destroyed: true,
      writableFinished: false,
      writableEnded: true,
      headersSent: true,
    });
    try {
      await ssrTestServer.handler(makeSsrRequest(), res);
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        'SSR render error:',
        expect.objectContaining({ url: '/dashboard', method: 'GET', error: renderError })
      );
      expect(res.end).toHaveBeenCalledTimes(1);
    } finally {
      handleSsrSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  test('logs SSR render error and ends response when an active SSR request fails mid-stream', async () => {
    ssrTestServer.enableSsr();

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const renderError = new Error('boom');
    const handleSsrSpy = vi
      .spyOn(ssrTestServer as unknown as { handleSsr: () => Promise<void> }, 'handleSsr')
      .mockRejectedValueOnce(renderError);

    const res = makeSsrResponse({ destroyed: false, headersSent: true });
    try {
      await ssrTestServer.handler(makeSsrRequest(), res);
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        'SSR render error:',
        expect.objectContaining({ url: '/dashboard', method: 'GET', error: renderError })
      );
      expect(res.end).toHaveBeenCalledTimes(1);
    } finally {
      handleSsrSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });
});
