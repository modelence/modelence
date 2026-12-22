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

  test('persists a key when the home filesystem does not support links', async () => {
    vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' });
    });
    const first = await launch();
    expect(await launch()).toBe(first);
    expect(fs.readdirSync(dir)).toEqual(['machine-id']);
  });
});
