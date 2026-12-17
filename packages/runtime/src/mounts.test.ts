import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matchMount, prepareMounts, stripMountPrefix } from './mounts';

describe('mount matching', () => {
  it('picks the longest matching prefix and strips it', () => {
    const mounts = [{ path: '/' }, { path: '/docs' }, { path: '/docs/api' }];
    const result = ['/', '/about', '/docs', '/docs/', '/docs/intro', '/docs/api/x', '/docsx'].map(
      (urlPath) => {
        const mount = matchMount(mounts, urlPath);
        return `${mount?.path} ${stripMountPrefix(mount?.path ?? '/', urlPath)}`;
      }
    );
    expect(result).toEqual([
      '/ /',
      '/ /about',
      '/docs /',
      '/docs /',
      '/docs /intro',
      '/docs/api /x',
      '/ /docsx',
    ]);
    expect(matchMount([{ path: '/docs' }], '/about')).toBeNull();
  });
});

describe('prepareMounts', () => {
  let baseDir = '';

  beforeEach(async () => {
    vi.restoreAllMocks();
    baseDir = await mkdtemp(join(tmpdir(), 'modelence-mounts-'));
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  it('canonicalizes symlinked mount directories and keeps index.html inside root', async () => {
    const targetDir = join(baseDir, 'real-dist');
    const linkDir = join(baseDir, 'dist-link');
    await mkdir(targetDir, { recursive: true });
    await writeFile(join(targetDir, 'index.html'), '<h1>ok</h1>');
    await symlink(targetDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

    const [prepared] = prepareMounts([{ path: '/', dir: 'dist-link' }], baseDir);

    expect(prepared.root).toBe(realpathSync(targetDir));
    expect(prepared.index).toBe(join(realpathSync(targetDir), 'index.html'));
  });

  it('sets index to null when mount has no index.html', async () => {
    const docsDir = join(baseDir, 'docs');
    await mkdir(docsDir, { recursive: true });
    await writeFile(join(docsDir, 'guide.txt'), 'guide');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const [prepared] = prepareMounts([{ path: '/docs', dir: 'docs' }], baseDir);

    expect(prepared.root).toBe(realpathSync(docsDir));
    expect(prepared.index).toBeNull();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('No index.html'));
  });
});
