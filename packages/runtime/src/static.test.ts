import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const realpathOverrides = new Map<string, string | Error>();

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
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

const { resolveStaticFile } = await import('./static');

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
