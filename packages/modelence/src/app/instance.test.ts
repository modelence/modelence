import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

describe('development instance identity', () => {
  let home: string;
  let dir: string;
  let file: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'modelence-home-'));
    dir = path.join(home, '.modelence');
    file = path.join(dir, 'machine-id');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.stubEnv('MODELENCE_ENVIRONMENT_ID', 'test');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function launch() {
    vi.resetModules();
    const { getInstanceId } = await import('./instance');
    return getInstanceId();
  }

  test('adopts the key another process publishes between the first read and creation', async () => {
    fs.mkdirSync(dir);
    vi.spyOn(fs, 'mkdirSync').mockImplementationOnce(() => {
      fs.writeFileSync(file, 'other-process\n');
      return undefined;
    });
    const id = await launch();

    expect(fs.readFileSync(file, 'utf8')).toBe('other-process\n');
    expect(fs.readdirSync(dir)).toEqual(['machine-id']);
    expect(await launch()).toBe(id);
  });

  test.each(['', '  \n'])(
    'repairs a blank key and reuses it on the next launch (case %#)',
    async (blank) => {
      fs.mkdirSync(dir);
      fs.writeFileSync(file, blank);
      const first = await launch();
      const key = fs.readFileSync(file, 'utf8');
      expect(key.trim()).toBeTruthy();

      vi.spyOn(os, 'hostname').mockReturnValue('changed-host');
      expect(await launch()).toBe(first);
      expect(fs.readFileSync(file, 'utf8')).toBe(key);
      expect(fs.readdirSync(dir)).toEqual(['machine-id']);
    }
  );

  test('adopts a repair already in progress', async () => {
    fs.mkdirSync(dir);
    fs.writeFileSync(file, '');
    const pending = path.join(dir, '.machine-id-repair');
    fs.writeFileSync(pending, 'other-process\n');
    const first = await launch();

    fs.renameSync(pending, file);
    expect(await launch()).toBe(first);
    expect(fs.readdirSync(dir)).toEqual(['machine-id']);
  });

  test('preserves a key another launch saves just before repair', async () => {
    fs.mkdirSync(dir);
    fs.writeFileSync(file, '');
    const link = fs.linkSync;
    vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
      if (destination !== file) {
        fs.writeFileSync(file, 'other-process\n');
      }
      link(source, destination);
    });

    const first = await launch();
    expect(fs.readFileSync(file, 'utf8')).toBe('other-process\n');
    expect(fs.readdirSync(dir)).toEqual(['machine-id']);
    expect(await launch()).toBe(first);
  });

  test('keeps a fresh key across launches and separates environments', async () => {
    const first = await launch();
    const key = fs.readFileSync(file, 'utf8');
    expect(key.trim()).toBeTruthy();
    expect(await launch()).toBe(first);
    vi.stubEnv('MODELENCE_ENVIRONMENT_ID', 'another');
    expect(await launch()).not.toBe(first);
    expect(fs.readFileSync(file, 'utf8')).toBe(key);
    expect(fs.readdirSync(dir)).toEqual(['machine-id']);
  });

  test('falls back to the hostname when the home directory is unavailable', async () => {
    fs.writeFileSync(dir, 'unavailable');
    const first = await launch();
    expect(await launch()).toBe(first);
    vi.spyOn(os, 'hostname').mockReturnValue('other-host');
    expect(await launch()).not.toBe(first);
    expect(fs.readFileSync(dir, 'utf8')).toBe('unavailable');
  });

  test.each([false, true])('persists a key without hard links (blank file: %s)', async (blank) => {
    if (blank) {
      fs.mkdirSync(dir);
      fs.writeFileSync(file, '');
    }
    vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' });
    });
    const first = await launch();
    expect(fs.readFileSync(file, 'utf8').trim()).toBeTruthy();
    expect(await launch()).toBe(first);
    expect(fs.readdirSync(dir)).toEqual(['machine-id']);
  });
});
