import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import os from 'os';
import { dirname, join } from 'path';

/*
  Saved CLI logins, in the user's home directory (never in the project).
  MODELENCE_HOME changes the location (tests, sandboxes).

  A login covers one app on one Studio host, and lists what it may do in
  each of that app's environments, as approved in the browser. Studio keeps
  it valid for 30 days after its last use, with no limit on the total, so
  the CLI keeps no end date: a login stays until `modelence logout`, until a
  new sign-in for the same app replaces it, or Studio rejects it (401) and
  the command signs in again.

  A pending sign-in is one started where nobody watches the terminal (an
  agent's shell): the CLI printed the link and exited, and the next run
  picks the token up once the person has approved, instead of starting over.
*/

const AUTH_FILE = 'auth.json';

/*
  Changes to the file are read, changed and written whole, so two commands
  at once (an agent deploying two apps) would drop each other's change; a
  lock file next to it takes turns. A holder needs milliseconds, so a lock
  older than this was left by a command that died, and is taken over.
  Two commands that find the same stale lock at once can, rarely, both take
  it over. That only loses one of their changes, never the file: each write
  is whole, through a temporary file, so the worst case is a login or a
  pending sign-in that is asked for again.
*/
const LOCK_STALE_MS = 10 * 1000;
const LOCK_RETRY_MS = 25;

export type LoginAccess = 'read' | 'write';

export interface LoginEnvironment {
  alias: string;
  access: LoginAccess;
}

export interface CachedLogin {
  token: string;
  appId: string;
  appAlias: string;
  environments: LoginEnvironment[];
}

export interface PendingSignIn {
  code: string;
  // Absent for a Studio that predates PKCE.
  codeVerifier?: string;
  verificationUrl: string;
  expiresAt: string;
}

// Which app a command works on: its id from .modelence/project.json, or --app.
export interface AppRef {
  appId?: string;
  appAlias?: string;
}

interface LegacyToken {
  token: string;
  expiresAt: string;
}

interface AuthFile {
  // Saved by CLIs before logins were per app: one token per host, an hour at most.
  hosts?: Record<string, LegacyToken>;
  logins?: Record<string, CachedLogin[]>;
  // Per host, then per project directory, app and environment (pendingSignInKey).
  pending?: Record<string, Record<string, PendingSignIn>>;
}

export function getAuthCachePath(): string {
  const home = process.env.MODELENCE_HOME || join(os.homedir(), '.modelence');
  return join(home, AUTH_FILE);
}

function parseAuthFile(text: string): AuthFile | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function readAuthFile(): Promise<AuthFile> {
  const text = await fs.readFile(getAuthCachePath(), 'utf8').catch(() => null);
  return (text !== null && parseAuthFile(text)) || {};
}

/*
  For a change: a file that can't be parsed is moved aside, not written
  over, so the tokens in it can still be found (and revoked) by hand.
*/
async function readAuthFileForUpdate(path: string): Promise<AuthFile> {
  let text: string;
  try {
    text = await fs.readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw error;
  }
  const parsed = parseAuthFile(text);
  if (parsed) {
    return parsed;
  }
  const aside = `${path}.corrupt-${Date.now()}`;
  await fs.rename(path, aside);
  console.warn(`${path} could not be read, so it was moved to ${aside}. Saved logins start over.`);
  return {};
}

// Through a temporary file, so commands running side by side never read half a file.
async function writeAuthFile(content: AuthFile): Promise<void> {
  const path = getAuthCachePath();
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(content, null, 2) + '\n', { mode: 0o600 });
  await fs.rename(temporary, path);
}

// Reads, changes and writes the file while holding the lock.
async function updateAuthFile(change: (current: AuthFile) => AuthFile): Promise<void> {
  const path = getAuthCachePath();
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const release = await acquireLock(`${path}.lock`);
  try {
    await writeAuthFile(change(await readAuthFileForUpdate(path)));
  } finally {
    await release();
  }
}

async function acquireLock(path: string): Promise<() => Promise<void>> {
  // Ours, so a lock taken over from us while we were stuck isn't released by us.
  const owner = `${process.pid}-${randomBytes(8).toString('hex')}`;
  for (;;) {
    try {
      await fs.writeFile(path, owner, { flag: 'wx', mode: 0o600 });
      return async () => {
        if ((await fs.readFile(path, 'utf8').catch(() => null)) === owner) {
          await fs.rm(path, { force: true });
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
    }
    if (await isStaleLock(path)) {
      await fs.rm(path, { force: true });
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
}

async function isStaleLock(path: string): Promise<boolean> {
  try {
    return Date.now() - (await fs.stat(path)).mtimeMs > LOCK_STALE_MS;
  } catch {
    // Released meanwhile: try again at once.
    return true;
  }
}

function isFresh(expiresAt: string | undefined): boolean {
  return expiresAt !== undefined && new Date(expiresAt).getTime() > Date.now();
}

/*
  By id first: an alias can name a newer app than an old login's (an app
  deleted and created again under the same alias).
*/
export async function readLogin(host: string, app: AppRef): Promise<CachedLogin | null> {
  const { logins = {} } = await readAuthFile();
  const saved = (logins[host] ?? []).filter((candidate) => Boolean(candidate?.token));
  const byId = app.appId ? saved.find((candidate) => candidate.appId === app.appId) : undefined;
  const byAlias = app.appAlias
    ? saved.find((candidate) => candidate.appAlias === app.appAlias)
    : undefined;
  return byId ?? byAlias ?? null;
}

/*
  Replaces the host's login for the same app, and any that still carries
  its alias: one left from an app deleted and created again under that
  alias would otherwise keep answering for --app.

  A replaced login is only dropped, not revoked in Studio: another command
  may still be running with it (a deploy following its build while an
  agent signs in for another environment), and revoking it would cut that
  command off. Once dropped nothing uses it, so Studio ends it 30 days
  after its last use.
*/
export async function writeLogin(host: string, login: CachedLogin): Promise<void> {
  await updateAuthFile((current) => {
    const others = (current.logins?.[host] ?? []).filter(
      (candidate) => candidate.appId !== login.appId && candidate.appAlias !== login.appAlias
    );
    return { ...current, logins: { ...current.logins, [host]: [...others, login] } };
  });
}

// Whether the login was approved for this access to the environment.
export function loginAllows(
  environments: LoginEnvironment[],
  envAlias: string,
  access: LoginAccess
): boolean {
  const environment = environments.find((candidate) => candidate.alias === envAlias);
  return Boolean(environment) && (access === 'read' || environment?.access === 'write');
}

// Every saved token, expired ones included, so logout can revoke them all
// server-side; one host's when a host is given.
export async function listCachedTokens(host?: string): Promise<{ host: string; token: string }[]> {
  const { hosts = {}, logins = {} } = await readAuthFile();
  const legacy = Object.entries(hosts).map(([entryHost, cached]) => ({
    host: entryHost,
    token: cached?.token,
  }));
  const current = Object.entries(logins).flatMap(([entryHost, entries]) =>
    (entries ?? []).map((login) => ({ host: entryHost, token: login.token }))
  );
  return [...legacy, ...current].filter(
    (entry): entry is { host: string; token: string } =>
      (!host || entry.host === host) && Boolean(entry.token)
  );
}

// Everything saved for one host, or for all of them.
export async function clearCachedToken(host?: string): Promise<void> {
  await updateAuthFile((current) => {
    if (!host) {
      return {};
    }
    const { [host]: _legacy, ...hosts } = current.hosts ?? {};
    const { [host]: _logins, ...logins } = current.logins ?? {};
    const { [host]: _pending, ...pending } = current.pending ?? {};
    return { hosts, logins, pending };
  });
}

/*
  A pending sign-in belongs to the project it was started in, not only to
  the app it names. Two new projects name no app yet, and one must never
  collect the login approved for the other, then deploy into that app.
  The environment is part of it too: the page preselects it, so a link
  started for staging must not be collected by a production deploy.
*/
export function pendingSignInKey(projectDir: string, app: AppRef, envAlias?: string): string {
  return JSON.stringify([projectDir, app.appId ?? app.appAlias ?? '', envAlias ?? '']);
}

export async function readPendingSignIn(host: string, key: string): Promise<PendingSignIn | null> {
  const { pending = {} } = await readAuthFile();
  const entry = pending[host]?.[key];
  return entry && isFresh(entry.expiresAt) ? entry : null;
}

export async function writePendingSignIn(
  host: string,
  key: string,
  entry: PendingSignIn
): Promise<void> {
  await updateAuthFile((current) => {
    // Drops the host's expired ones too, left by sign-ins nobody approved.
    const fresh = Object.entries(current.pending?.[host] ?? {}).filter(([, pending]) =>
      isFresh(pending?.expiresAt)
    );
    return {
      ...current,
      pending: { ...current.pending, [host]: { ...Object.fromEntries(fresh), [key]: entry } },
    };
  });
}

export async function clearPendingSignIn(host: string, key: string): Promise<void> {
  await updateAuthFile((current) => {
    const { [key]: _removed, ...rest } = current.pending?.[host] ?? {};
    return { ...current, pending: { ...current.pending, [host]: rest } };
  });
}
