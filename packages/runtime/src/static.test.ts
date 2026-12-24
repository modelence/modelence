import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import type { Server as HttpServer, ServerResponse } from 'node:http';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';

const realpathOverrides = new Map<string, string | Error>();
let createReadStreamOverride:
  | ((path: Parameters<typeof import('node:fs').createReadStream>[0]) => unknown)
  | null = null;
const openedStreams: unknown[] = [];

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    createReadStream: (
      path: Parameters<typeof actual.createReadStream>[0],
      options?: Parameters<typeof actual.createReadStream>[1]
    ) => {
      const stream = createReadStreamOverride
        ? createReadStreamOverride(path)
        : actual.createReadStream(path, options);
      openedStreams.push(stream);
      return stream;
    },
    realpathSync: Object.assign(
      (path: Parameters<typeof actual.realpathSync>[0], ...args: unknown[]) => {
        const key = String(path);
        const override = realpathOverrides.get(key);
        if (override instanceof Error) {
          throw override;
        }
        if (override !== undefined) {
          return override;
        }
        return (actual.realpathSync as (...a: unknown[]) => unknown)(path, ...args);
      },
      actual.realpathSync
    ),
  };
});

const { resolveStaticFile, sendFile } = await import('./static');

describe('resolveStaticFile', () => {
  let baseDir = '';
  let rootDir = '';
  let realRootDir = '';
  let outsideSecret = '';
  let outsideIndex = '';

  beforeEach(async () => {
    realpathOverrides.clear();
    baseDir = await mkdtemp(join(tmpdir(), 'modelence-static-'));
    rootDir = join(baseDir, 'dist');
    await mkdir(join(rootDir, 'assets'), { recursive: true });
    await mkdir(join(rootDir, 'docs'), { recursive: true });
    await writeFile(join(rootDir, 'index.html'), '<h1>home</h1>');
    await writeFile(join(rootDir, 'assets', 'app.js'), 'console.log(1)');
    await writeFile(join(rootDir, 'docs', 'index.html'), '<h1>docs</h1>');

    realRootDir = realpathSync(rootDir);
    outsideSecret = join(realpathSync(baseDir), '.env');
    outsideIndex = join(realpathSync(baseDir), 'outside-index.html');
    await writeFile(outsideSecret, 'SECRET=top-secret');
    await writeFile(outsideIndex, '<h1>leaked</h1>');
  });

  afterEach(async () => {
    realpathOverrides.clear();
    await rm(baseDir, { recursive: true, force: true });
  });

  it('serves regular files and directory index.html inside the mount root', () => {
    expect(resolveStaticFile(rootDir, '/assets/app.js?v=1')).toBe(
      join(realRootDir, 'assets', 'app.js')
    );
    expect(resolveStaticFile(rootDir, '/docs')).toBe(join(realRootDir, 'docs', 'index.html'));
    expect(resolveStaticFile(rootDir, '/')).toBe(join(realRootDir, 'index.html'));
  });

  it('blocks lexical path traversal and malformed URL encoding', () => {
    expect(resolveStaticFile(rootDir, '/../.env')).toBeNull();
    expect(resolveStaticFile(rootDir, '/..%2F.env')).toBeNull();
    expect(resolveStaticFile(rootDir, '/%E0%A4%A')).toBeNull();
  });

  it('blocks symlinks that escape the mount root via target path', async () => {
    const linkPath = join(rootDir, 'secret.env');
    await writeFile(linkPath, 'placeholder');
    realpathOverrides.set(linkPath, outsideSecret);

    expect(resolveStaticFile(rootDir, '/secret.env')).toBeNull();
  });

  it('blocks directory index.html symlinks that escape the mount root', async () => {
    const escapedIndex = join(rootDir, 'docs', 'index.html');
    realpathOverrides.set(escapedIndex, outsideIndex);

    expect(resolveStaticFile(rootDir, '/docs')).toBeNull();
  });

  it('blocks a real symlinked directory pointing outside the mount root', async () => {
    const outsideDir = join(baseDir, 'outside-dir');
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, 'secret.txt'), 'hidden');

    const linkDir = join(rootDir, 'escape-dir');
    // Junctions on Windows require no elevation while behaving as directory symlinks.
    await symlink(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

    expect(resolveStaticFile(rootDir, '/escape-dir/secret.txt')).toBeNull();
  });

  it('allows symlinks that resolve inside the mount root and rejects broken symlinks', () => {
    const internalAlias = join(rootDir, 'alias.js');
    realpathOverrides.set(internalAlias, join(realRootDir, 'assets', 'app.js'));
    expect(resolveStaticFile(rootDir, '/alias.js')).toBe(join(realRootDir, 'assets', 'app.js'));

    const brokenLink = join(rootDir, 'broken.js');
    realpathOverrides.set(brokenLink, new Error('ENOENT'));
    expect(resolveStaticFile(rootDir, '/broken.js')).toBeNull();
  });
});

describe('sendFile', () => {
  let tempDir = '';
  const servers: HttpServer[] = [];

  async function listen(server: HttpServer): Promise<number> {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Server failed to bind');
    }
    return addr.port;
  }

  function makeMockResponse(overrides: Partial<ServerResponse> = {}) {
    const emitter = new EventEmitter();
    const res = Object.assign(emitter, {
      destroyed: false,
      writableEnded: false,
      writableFinished: false,
      headersSent: false,
      writeHead: vi.fn().mockReturnThis(),
      end: vi.fn(),
      destroy: vi.fn(() => {
        res.destroyed = true;
      }),
      ...overrides,
    });
    return res as unknown as ServerResponse & {
      writeHead: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
      destroy: ReturnType<typeof vi.fn>;
    };
  }

  beforeEach(async () => {
    createReadStreamOverride = null;
    openedStreams.length = 0;
    tempDir = await mkdtemp(join(tmpdir(), 'modelence-sendfile-'));
    await mkdir(join(tempDir, 'assets'), { recursive: true });
    await writeFile(join(tempDir, 'index.html'), '<h1>hello</h1>');
    await writeFile(join(tempDir, 'assets', 'app.abcdef12.js'), 'console.log(1);');
  });

  afterEach(async () => {
    createReadStreamOverride = null;
    openedStreams.length = 0;
    for (const server of servers.splice(0)) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  it('serves static files with expected Content-Type and Cache-Control headers', async () => {
    const server = createHttpServer((req, res) => {
      const target =
        req.url === '/asset'
          ? join(tempDir, 'assets', 'app.abcdef12.js')
          : join(tempDir, 'index.html');
      sendFile(res, target);
    });
    const port = await listen(server);

    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(htmlRes.headers.get('cache-control')).toBe('no-cache');
    expect(await htmlRes.text()).toBe('<h1>hello</h1>');

    const assetRes = await fetch(`http://127.0.0.1:${port}/asset`);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(assetRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await assetRes.text()).toBe('console.log(1);');
  });

  describe('Cache-Control for files in assets/ and static/', () => {
    async function cacheControlOf(...path: string[]) {
      const file = join(tempDir, ...path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, 'x');
      const res = makeMockResponse();
      const stream = new PassThrough();
      createReadStreamOverride = () => stream;
      sendFile(res, file);
      stream.emit('open');
      return res.writeHead.mock.calls[0][1]['Cache-Control'];
    }

    it.each([
      'index-BkX_2-aQ.js', // Vite, Rollup
      'index-DiwrgTda.css',
      'index-DiwrgTda.js.map',
      'logo.3fae1b2c.svg', // Vite 2, Parcel
      'main.3f2a1b9c.chunk.js', // webpack
      'main.0a1b2c3d4e5f60718293.js',
      'chunk-5QK7ZJ2A.js', // esbuild
    ])('caches %s forever: a content hash names it', async (name) => {
      expect(await cacheControlOf('assets', name)).toBe('public, max-age=31536000, immutable');
    });

    it.each([
      'hero-background.png',
      'app-styles.css',
      'app-settings.js',
      'main.bundle.js',
      'Team-Portrait.jpg',
      'Guide-Homepage.pdf',
      'banner-1200x630.jpg',
      'photo-2024-06-12.jpg',
      'logo-20240612.png',
      'inter-latin-400-normal.woff2',
    ])('revalidates %s: a deploy can change it under the same name', async (name) => {
      expect(await cacheControlOf('assets', name)).toBe('no-cache');
    });

    it('revalidates pages, also when the mounted directory itself is called static', async () => {
      expect(await cacheControlOf('static', 'getting-started.html')).toBe('no-cache');
      expect(await cacheControlOf('static', 'post-3f2a1b9c.html')).toBe('no-cache');
    });
  });

  it('destroys the ReadStream when a client aborts mid-transfer', async () => {
    const stream = new PassThrough();
    const streamClosed = new Promise<void>((resolve) => stream.once('close', () => resolve()));
    createReadStreamOverride = () => stream;

    let serverResponse!: ServerResponse;
    const server = createHttpServer((_req, res) => {
      serverResponse = res;
      sendFile(res, join(tempDir, 'assets', 'app.abcdef12.js'));
      stream.emit('open');
      stream.write('first-chunk');
    });
    const port = await listen(server);

    await new Promise<void>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/' }, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', reject);
      req.end();
    });

    await streamClosed;
    expect(stream.destroyed).toBe(true);
    expect(serverResponse.listenerCount('close')).toBe(0);
  });

  it('destroys the stream and skips writeHead when response closes before open', () => {
    const stream = new PassThrough();
    const destroySpy = vi.spyOn(stream, 'destroy');
    createReadStreamOverride = () => stream;

    const res = makeMockResponse();
    sendFile(res, join(tempDir, 'index.html'));

    // Client disconnects while file open is pending
    res.destroyed = true;
    res.emit('close');
    expect(destroySpy).toHaveBeenCalledTimes(1);

    // Late open event must not write headers or pipe to destroyed response
    stream.emit('open');
    expect(res.writeHead).not.toHaveBeenCalled();
  });

  it('does not open a stream when response is already destroyed or ended', () => {
    const destroyedRes = makeMockResponse({ destroyed: true });
    sendFile(destroyedRes, join(tempDir, 'index.html'));
    expect(openedStreams).toHaveLength(0);
    expect(destroyedRes.writeHead).not.toHaveBeenCalled();

    const endedRes = makeMockResponse({ writableEnded: true });
    sendFile(endedRes, join(tempDir, 'index.html'));
    expect(openedStreams).toHaveLength(0);
    expect(endedRes.writeHead).not.toHaveBeenCalled();
  });

  it('returns 500 for open errors on active responses and ignores errors after disconnect', async () => {
    const activeRes = makeMockResponse();
    const missingStream = new PassThrough();
    createReadStreamOverride = () => missingStream;

    sendFile(activeRes, join(tempDir, 'missing.txt'));
    missingStream.emit('error', new Error('ENOENT'));
    expect(activeRes.writeHead).toHaveBeenCalledWith(500, { 'Content-Type': 'text/plain' });
    expect(activeRes.end).toHaveBeenCalledWith('Internal server error');
    expect(activeRes.listenerCount('close')).toBe(0);

    const disconnectedRes = makeMockResponse({ destroyed: true });
    const disconnectedStream = new PassThrough();
    createReadStreamOverride = () => disconnectedStream;

    // Force entry before open by toggling destroyed after sendFile registers listeners
    disconnectedRes.destroyed = false;
    sendFile(disconnectedRes, join(tempDir, 'missing.txt'));
    disconnectedRes.destroyed = true;
    disconnectedStream.emit('error', new Error('ENOENT'));
    expect(disconnectedRes.writeHead).not.toHaveBeenCalled();
  });
});
