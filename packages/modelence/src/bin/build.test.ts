import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, test, vi } from 'vitest';

const tsupBuildMock = vi.fn();
const viteBuildMock = vi.fn();

vi.mock('tsup', () => ({
  build: tsupBuildMock,
}));

vi.mock('vite', () => ({
  build: viteBuildMock,
}));

vi.mock('./config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./config')>();
  return {
    ...actual,
    getBuildPath: vi.fn(() => join(tmpdir(), 'modelence-build-unit-test', '.modelence', 'build')),
    getModelencePath: vi.fn(() => join(tmpdir(), 'modelence-build-unit-test', '.modelence')),
    getPostBuildCommand: vi.fn(() => undefined),
    getServerPath: vi.fn(() => 'src/server/server.ts'),
  };
});

afterEach(() => {
  vi.clearAllMocks();
});

test('runs each vite plugin once per client and ssr build', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'modelence-build-'));
  try {
    await mkdir(join(dir, 'src/client'), { recursive: true });
    await writeFile(join(dir, 'index.html'), '<html><head></head><body></body></html>');
    await writeFile(join(dir, 'src/client/index.tsx'), 'export default 1');
    await writeFile(join(dir, 'server.ts'), 'export default 1');
    await writeFile(
      join(dir, 'modelence.config.ts'),
      "export default { serverDir: '.', serverEntry: 'server.ts' }"
    );
    await writeFile(
      join(dir, 'vite.config.mjs'),
      `import { appendFileSync } from 'node:fs';
      export default {
        plugins: [{
          name: 'record-build',
          configResolved(config) {
            appendFileSync('targets.txt', config.build.ssr ? 'ssr\\n' : 'client\\n');
          },
        }],
      };`
    );

    await promisify(execFile)(
      process.execPath,
      [createRequire(import.meta.url).resolve('tsx/cli'), join(__dirname, 'modelence.ts'), 'build'],
      { cwd: dir }
    );
    expect(await readFile(join(dir, 'targets.txt'), 'utf8')).toBe('client\nssr\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);

test('rejects with Build failed when server build fails instead of hanging', async () => {
  const { build } = await import('./build');
  tsupBuildMock.mockRejectedValueOnce(new Error('esbuild syntax error'));
  viteBuildMock.mockResolvedValue(undefined);

  await expect(build()).rejects.toThrow('Build failed');
  expect(viteBuildMock).not.toHaveBeenCalled();
}, 2000);
