import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, readdir, rm, stat, readFile, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearCachedToken,
  clearPendingSignIn,
  getAuthCachePath,
  listCachedTokens,
  loginAllows,
  pendingSignInKey,
  readLogin,
  readPendingSignIn,
  writeLogin,
  writePendingSignIn,
  type CachedLogin,
} from './authCache';
import { readProject, updateProject } from './project';

let home: string;
let previousHome: string | undefined;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'modelence-home-'));
  previousHome = process.env.MODELENCE_HOME;
  process.env.MODELENCE_HOME = home;
});

afterEach(async () => {
  if (previousHome === undefined) {
    delete process.env.MODELENCE_HOME;
  } else {
    process.env.MODELENCE_HOME = previousHome;
  }
  await rm(home, { recursive: true, force: true });
});

describe('auth cache', () => {
  const host = 'https://cloud.example.com';
  const other = 'https://other.example.com';
  const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60 * 1000).toISOString();
  const login = (token: string, appId = 'app-1', appAlias = `${appId}-alias`): CachedLogin => ({
    token,
    appId,
    appAlias,
    environments: [{ alias: 'prod', access: 'write' }],
  });

  it('returns nothing before a login is saved', async () => {
    expect(await readLogin(host, { appId: 'app-1' })).toBeNull();
  });

  it('keeps one login per app and host, found by id or alias, in a private file', async () => {
    await writeLogin(host, login('tok-1'));
    await writeLogin(host, login('tok-2', 'app-2'));
    await writeLogin(other, login('tok-3'));
    expect((await readLogin(host, { appId: 'app-1' }))?.token).toBe('tok-1');
    expect((await readLogin(host, { appAlias: 'app-2-alias' }))?.token).toBe('tok-2');
    expect((await readLogin(other, { appId: 'app-1' }))?.token).toBe('tok-3');
    expect(await readLogin(host, { appId: 'app-3' })).toBeNull();

    const mode = (await stat(getAuthCachePath())).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("replaces an app's login", async () => {
    await writeLogin(host, login('first'));
    await writeLogin(host, login('second'));
    expect((await readLogin(host, { appId: 'app-1' }))?.token).toBe('second');
    expect((await listCachedTokens(host)).map((entry) => entry.token)).toEqual(['second']);
  });

  // Studio slides the end of a login on every use, so the CLI keeps no end date.
  it('keeps a login however old it is, until Studio rejects it', async () => {
    await writeFile(
      getAuthCachePath(),
      JSON.stringify({
        logins: { [host]: [{ ...login('old'), expiresAt: inMinutes(-60 * 24 * 60) }] },
      })
    );
    expect((await readLogin(host, { appId: 'app-1' }))?.token).toBe('old');
  });

  // An app deleted and created again under the same alias.
  it('replaces a login that still carries the alias of a newer app', async () => {
    await writeLogin(host, login('stale', 'old-app', 'shop'));
    await writeLogin(host, login('fresh', 'new-app', 'shop'));
    expect((await readLogin(host, { appAlias: 'shop' }))?.token).toBe('fresh');
    expect((await listCachedTokens(host)).map((entry) => entry.token)).toEqual(['fresh']);
  });

  it('prefers the login with the app id over one that only shares the alias', async () => {
    await writeFile(
      getAuthCachePath(),
      JSON.stringify({
        logins: { [host]: [login('stale', 'old-app', 'shop'), login('fresh', 'new-app', 'shop')] },
      })
    );
    expect((await readLogin(host, { appId: 'new-app', appAlias: 'shop' }))?.token).toBe('fresh');
  });

  it('tells which environments and access a login covers', () => {
    const environments = [
      { alias: 'production', access: 'read' as const },
      { alias: 'staging', access: 'write' as const },
    ];
    expect(loginAllows(environments, 'staging', 'write')).toBe(true);
    expect(loginAllows(environments, 'production', 'read')).toBe(true);
    expect(loginAllows(environments, 'production', 'write')).toBe(false);
    expect(loginAllows(environments, 'preview', 'read')).toBe(false);
  });

  // An agent deploying two apps at once must not lose either login.
  it('keeps every login when several are saved at once', async () => {
    const apps = Array.from({ length: 8 }, (_, index) => `app-${index}`);
    await Promise.all(apps.map((appId) => writeLogin(host, login(`tok-${appId}`, appId))));
    const tokens = (await listCachedTokens(host)).map((entry) => entry.token).sort();
    expect(tokens).toEqual(apps.map((appId) => `tok-${appId}`).sort());
    await expect(stat(`${getAuthCachePath()}.lock`)).rejects.toThrow();
  });

  it('takes over a lock left behind by a command that died', async () => {
    const lock = `${getAuthCachePath()}.lock`;
    await writeFile(lock, 'gone');
    const old = new Date(Date.now() - 60 * 1000);
    await utimes(lock, old, old);
    await writeLogin(host, login('tok-1'));
    expect((await readLogin(host, { appId: 'app-1' }))?.token).toBe('tok-1');
  });

  it('lists tokens saved by earlier CLIs too, for logout to revoke', async () => {
    await writeFile(
      getAuthCachePath(),
      JSON.stringify({ hosts: { [host]: { token: 'legacy', expiresAt: inMinutes(10) } } })
    );
    await writeLogin(other, login('tok-1'));
    expect(await listCachedTokens()).toEqual([
      { host, token: 'legacy' },
      { host: other, token: 'tok-1' },
    ]);
    expect(await listCachedTokens(other)).toEqual([{ host: other, token: 'tok-1' }]);
  });

  it('clears one host or all of them', async () => {
    await writeLogin(host, login('tok-1'));
    await writeLogin(other, login('tok-2'));
    await clearCachedToken(host);
    expect(await readLogin(host, { appId: 'app-1' })).toBeNull();
    expect((await readLogin(other, { appId: 'app-1' }))?.token).toBe('tok-2');
    await clearCachedToken();
    expect(await readLogin(other, { appId: 'app-1' })).toBeNull();
  });

  it('keeps a pending sign-in per host and app until it is collected or expires', async () => {
    const pending = {
      code: 'ABCD-2345',
      codeVerifier: 'secret',
      verificationUrl: 'https://cloud.example.com/cli/auth/verify?code=ABCD-2345',
      expiresAt: inMinutes(30),
    };
    const projectA = pendingSignInKey('/work/a', {});
    await writePendingSignIn(host, projectA, pending);
    expect(await readPendingSignIn(host, projectA)).toEqual(pending);
    // Another new project, or another app, never sees it.
    expect(await readPendingSignIn(host, pendingSignInKey('/work/b', {}))).toBeNull();
    expect(
      await readPendingSignIn(host, pendingSignInKey('/work/a', { appId: 'app-2' }))
    ).toBeNull();
    // Nor a deploy to another environment: the page preselected this one.
    const staging = pendingSignInKey('/work/a', { appId: 'app-1' }, 'staging');
    await writePendingSignIn(host, staging, pending);
    expect(
      await readPendingSignIn(host, pendingSignInKey('/work/a', { appId: 'app-1' }, 'production'))
    ).toBeNull();
    expect(await readPendingSignIn(host, staging)).toEqual(pending);

    await clearPendingSignIn(host, projectA);
    expect(await readPendingSignIn(host, projectA)).toBeNull();

    await writePendingSignIn(host, projectA, { ...pending, expiresAt: inMinutes(-1) });
    expect(await readPendingSignIn(host, projectA)).toBeNull();
  });

  it('drops expired pending sign-ins when it saves another', async () => {
    const pending = (expiresAt: string) => ({
      code: 'ABCD-2345',
      verificationUrl: 'https://cloud.example.com/cli/auth/verify',
      expiresAt,
    });
    await writePendingSignIn(host, pendingSignInKey('/work/old', {}), pending(inMinutes(-1)));
    await writePendingSignIn(host, pendingSignInKey('/work/live', {}), pending(inMinutes(5)));
    await writePendingSignIn(host, pendingSignInKey('/work/new', {}), pending(inMinutes(30)));
    const saved = JSON.parse(await readFile(getAuthCachePath(), 'utf8'));
    expect(Object.keys(saved.pending[host])).toEqual([
      pendingSignInKey('/work/live', {}),
      pendingSignInKey('/work/new', {}),
    ]);
  });

  // The tokens in it are still valid until revoked, so they must not be lost.
  it('moves a file it cannot read aside instead of writing over it', async () => {
    await writeFile(getAuthCachePath(), '{"logins": {', { mode: 0o600 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await writeLogin(host, login('tok'));
    expect((await readLogin(host, { appId: 'app-1' }))?.token).toBe('tok');
    const aside = (await readdir(home)).filter((name) => name.startsWith('auth.json.corrupt-'));
    expect(aside).toHaveLength(1);
    expect(await readFile(join(home, aside[0]), 'utf8')).toBe('{"logins": {');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not be read'));
    warn.mockRestore();
  });
});

describe('project file', () => {
  it('reads an empty project when the file is missing and merges updates', async () => {
    expect(await readProject(home)).toEqual({});
    await updateProject((project) => ({ ...project, appId: 'app1' }), home);
    await updateProject(
      (project) => ({
        ...project,
        hosts: { 'https://staging.example': { appId: 'app2' } },
      }),
      home
    );
    expect(await readProject(home)).toEqual({
      appId: 'app1',
      hosts: { 'https://staging.example': { appId: 'app2' } },
    });
    expect(await readFile(join(home, '.modelence', 'project.json'), 'utf8')).toMatch(/\n$/);
  });
});
