import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { loadModelenceConfig } from './modelenceConfig';

describe('loadModelenceConfig', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'modelence-config-'));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  async function writeConfig(source: string) {
    await writeFile(join(dir, 'modelence.config.ts'), source);
  }

  test('reads a default-exported config', async () => {
    await writeConfig(
      "export default { serverDir: './src/server', serverEntry: 'app.ts', postBuildCommand: 'echo done' }"
    );

    await expect(loadModelenceConfig()).resolves.toEqual({
      serverDir: './src/server',
      serverEntry: 'app.ts',
      postBuildCommand: 'echo done',
    });
  });

  test('reads a config of named exports', async () => {
    await writeConfig("export const serverDir = '.';\nexport const serverEntry = 'server.ts';");

    await expect(loadModelenceConfig()).resolves.toEqual({
      serverDir: '.',
      serverEntry: 'server.ts',
    });
  });

  test('rejects a config missing a required field', async () => {
    await writeConfig("export default { serverDir: '.' }");

    await expect(loadModelenceConfig()).rejects.toThrow(/serverEntry/);
  });
});
