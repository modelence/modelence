import { promises as fs } from 'fs';
import { resolve } from 'path';
import open from 'open';
import { parse as parseDotenv } from 'dotenv';
import {
  APP_SPEC_FILE_NAME,
  readAppSpecFile,
  type EnvDeclaration,
  type ValueEnvDeclaration,
} from './appSpec';
import { findDeclaration, planEnvPush, requireDeclaration, type EnvVarChange } from './envPush';
import {
  openEnvironment,
  type EnvironmentOptions,
  type EnvironmentSession,
} from './environmentSession';
import { formatTable, printJson, printLine, printNote } from './output';
import { promptHidden, readStdin } from './secretInput';
import { isTransientError } from './studioApi';

/*
  `modelence env`: the environment variables of a cloud environment.

  Coding agents run these commands, and all they print or are given as
  arguments ends up in a transcript. So a secret's value is never printed and
  never taken from an argument: it comes from the dashboard (`request`), a
  local file (`push`), stdin or a hidden prompt (`set`).

  Only names and values are sent. Whether a variable is a secret and where it
  is available come only from modelence.config.json, so a name has to be
  declared there before it gets a value.
*/

// Only a text variable comes with its value.
export type EnvVarSummary = TextEnvVar | SecretEnvVar | ResourceEnvVar;

interface EnvVarBase {
  key: string;
  scopes: string[];
}

interface ValueEnvVar extends EnvVarBase {
  status: 'set' | 'default' | 'missing' | 'optional';
  declared: boolean;
  updatedAt: string | null;
}

export interface TextEnvVar extends ValueEnvVar {
  kind: 'text';
  value: string | null;
}

export interface SecretEnvVar extends ValueEnvVar {
  kind: 'secret';
}

export interface ResourceEnvVar extends EnvVarBase {
  kind: 'resource';
  resource: string;
}

interface EnvList {
  variables: EnvVarSummary[];
  restartNeeded: boolean;
}

interface EnvSaved {
  saved: { key: string }[];
  restartNeeded: boolean;
}

export interface EnvSetOptions extends EnvironmentOptions {
  stdin?: boolean;
}

export interface EnvPushOptions extends EnvironmentOptions {
  file: string;
}

export interface EnvRequestOptions extends EnvironmentOptions {
  wait: boolean;
}

const REQUEST_POLL_INTERVAL_MS = 3000;
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

export async function envList(options: EnvironmentOptions & { json?: boolean }): Promise<void> {
  const session = await openEnvironment(options);
  const result = await session.get<EnvList>('/api/cli/env');
  if (options.json) {
    printJson(result);
    return;
  }
  if (result.variables.length === 0) {
    printNote('No environment variables.');
    return;
  }
  const rows = result.variables.map((variable) => [
    variable.key,
    describeStatus(variable),
    variable.scopes.join('+'),
    describeValue(variable),
  ]);
  formatTable([['NAME', 'STATUS', 'SCOPES', 'VALUE'], ...rows]).forEach((line) => printLine(line));
  noteRestart(result.restartNeeded, options);
}

function describeStatus(variable: EnvVarSummary): string {
  if (variable.kind === 'resource') {
    return 'resource';
  }
  return variable.status === 'missing' ? 'not set' : variable.status;
}

function describeValue(variable: EnvVarSummary): string {
  if (variable.kind === 'resource') {
    return `from ${variable.resource}`;
  }
  if (variable.kind === 'text') {
    return variable.value ?? '';
  }
  const hasValue = variable.status === 'set' || variable.status === 'default';
  return hasValue ? '(secret)' : '';
}

export async function envSet(entries: string[], options: EnvSetOptions): Promise<void> {
  const parsed = parseEntries(entries, options);
  // Every name is checked before a value is asked for or anyone signs in.
  const declarations = await readDeclarations();
  parsed.forEach((entry) => refuseInlineSecret(entry, requireDeclaration(declarations, entry.key)));
  const changes: EnvVarChange[] = [];
  for (const { key, value } of parsed) {
    changes.push({ key, value: value ?? (await readValue(key, options)) });
  }
  await save(await openEnvironment(options), changes, declarations, options);
}

// A name without a value still has to be asked for one.
interface EnvEntry {
  key: string;
  value?: string;
}

function parseEntries(entries: string[], options: EnvSetOptions): EnvEntry[] {
  const inline = entries.filter((entry) => entry.includes('='));
  if (inline.length === entries.length) {
    if (options.stdin) {
      throw new Error('With --stdin, pass only the name; the value is read from stdin.');
    }
    return inline.map((entry) => {
      const separator = entry.indexOf('=');
      return { key: entry.slice(0, separator), value: entry.slice(separator + 1) };
    });
  }
  if (entries.length > 1) {
    throw new Error('Set one name at a time, or several as NAME=value.');
  }
  return [{ key: entries[0] }];
}

// The value is not repeated: it may be the secret that shouldn't be here.
function refuseInlineSecret({ key, value }: EnvEntry, declaration: ValueEnvDeclaration): void {
  if (value !== undefined && declaration.type === 'secret') {
    throw new Error(
      `${key} is a secret, so it can't be given as NAME=value. Use "modelence env request ${key}", --stdin or the prompt.`
    );
  }
}

async function readValue(key: string, options: EnvSetOptions): Promise<string> {
  const value = options.stdin ? await readStdin() : await promptValue(key);
  if (value === '') {
    throw new Error(`No value given for ${key}.`);
  }
  return value;
}

async function promptValue(key: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error(
      `Use "modelence env request ${key}" to enter the value in the browser, or pipe it in with --stdin.`
    );
  }
  return await promptHidden(`Value for ${key} (hidden): `);
}

export async function envPush(options: EnvPushOptions): Promise<void> {
  const declarations = await readDeclarations();
  if (!declarations) {
    throw new Error(`There is no ${APP_SPEC_FILE_NAME} here to say which variables the app uses.`);
  }
  const path = resolve(process.cwd(), options.file);
  const content = await fs.readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    throw new Error(`Could not read ${options.file} (${error.code ?? error.message}).`);
  });
  const plan = planEnvPush(parseDotenv(content), declarations);
  for (const { key, reason } of plan.skipped) {
    printNote(`Skipped ${key}: ${reason}`);
  }
  if (plan.changes.length === 0) {
    throw new Error(`Nothing to push from ${options.file}.`);
  }
  const session = await openEnvironment(options);
  await save(session, plan.changes, declarations, options);
}

export async function envRemove(keys: string[], options: EnvironmentOptions): Promise<void> {
  const session = await openEnvironment(options);
  const { removed, restartNeeded } = await session.post<{
    removed: string[];
    restartNeeded: boolean;
  }>('/api/cli/env/remove', { keys });
  printLine(`Removed ${removed.join(', ')}`);
  noteRestart(restartNeeded, options);
}

// Sends a person to the dashboard for the values, and waits for them.
export async function envRequest(names: string[], options: EnvRequestOptions): Promise<void> {
  // As for `env set`, a name must be declared, and is checked before anyone signs in.
  const declarations = await readDeclarations();
  names.forEach((key) => requireDeclaration(declarations, key));
  const session = await openEnvironment(options);
  const before = await session.get<EnvList>('/api/cli/env');
  const keys =
    names.length > 0
      ? names
      : before.variables.flatMap((variable) =>
          variable.kind !== 'resource' &&
          variable.status === 'missing' &&
          findDeclaration(declarations, variable.key)?.type !== 'resource'
            ? [variable.key]
            : []
        );
  if (keys.length === 0) {
    printLine('Every required variable has a value.');
    return;
  }
  const { url } = await session.post<{ url: string }>('/api/cli/env/request', { keys });
  printLine(`Enter ${keys.join(', ')} at ${url}`);
  if (!options.wait) {
    return;
  }
  if (isOnHost(url, session.host)) {
    try {
      await open(url);
    } catch {
      // No browser here; the link is already printed.
    }
  }
  await waitForValues(session, keys, before.variables, options);
}

// Only a page of the Studio in use is opened; any other link is just printed.
export function isOnHost(url: string, host: string): boolean {
  return URL.canParse(url) && new URL(url).origin === new URL(host).origin;
}

async function waitForValues(
  session: EnvironmentSession,
  keys: string[],
  before: EnvVarSummary[],
  options: EnvironmentOptions
): Promise<void> {
  const deadline = Date.now() + REQUEST_TIMEOUT_MS;
  let waiting = keys;
  while (Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, REQUEST_POLL_INTERVAL_MS));
    const list = await fetchListIfReachable(session);
    if (!list) {
      continue;
    }
    const { variables, restartNeeded } = list;
    const saved = waiting.filter((key) => isSavedSince(key, before, variables));
    saved.forEach((key) => printLine(`${key}: set`));
    waiting = waiting.filter((key) => !saved.includes(key));
    if (waiting.length === 0) {
      noteRestart(restartNeeded, options);
      return;
    }
  }
  throw new Error(
    `Still no new value for ${waiting.join(', ')} after 10 minutes. The link keeps working; "modelence env list" shows what is set.`
  );
}

// Null when Studio can't be reached just now: the person is still typing.
async function fetchListIfReachable(session: EnvironmentSession): Promise<EnvList | null> {
  try {
    return await session.get<EnvList>('/api/cli/env');
  } catch (error) {
    if (isTransientError(error)) {
      return null;
    }
    throw error;
  }
}

// A value saved again counts, so an existing one can be replaced this way.
export function isSavedSince(
  key: string,
  before: EnvVarSummary[],
  after: EnvVarSummary[]
): boolean {
  const savedAt = (variables: EnvVarSummary[]) => {
    const variable = variables.find((candidate) => candidate.key === key);
    return variable && variable.kind !== 'resource' && variable.status === 'set'
      ? variable.updatedAt
      : null;
  };
  const current = savedAt(after);
  return current !== null && current !== savedAt(before);
}

async function save(
  session: EnvironmentSession,
  variables: EnvVarChange[],
  declarations: Record<string, EnvDeclaration> | null,
  options: EnvironmentOptions
): Promise<void> {
  const { saved, restartNeeded } = await session.post<EnvSaved>('/api/cli/env', { variables });
  const settings = saved.map(({ key }) => ({ key, ...settingsOf(declarations, key) }));
  for (const { key, type, scopes } of settings) {
    printLine(`Set ${key} (${type}, ${scopes.join('+')})`);
  }
  if (settings.some(({ scopes }) => scopes.includes('build'))) {
    printNote('Build variables reach the app with its next deploy.');
  }
  noteRestart(restartNeeded, options);
}

// As modelence.config.json declares a variable, with its defaults.
function settingsOf(
  declarations: Record<string, EnvDeclaration> | null,
  key: string
): { type: string; scopes: string[] } {
  const declaration = findDeclaration(declarations, key);
  if (!declaration || declaration.type === 'resource') {
    return { type: 'text', scopes: ['runtime'] };
  }
  return { type: declaration.type ?? 'text', scopes: declaration.scopes ?? ['runtime'] };
}

function noteRestart(restartNeeded: boolean, { app, env, host }: EnvironmentOptions): void {
  if (restartNeeded) {
    const target = [app ? `--app ${app}` : null, `--env ${env}`, host ? `--host ${host}` : null]
      .filter(Boolean)
      .join(' ');
    printNote(`Restart to apply runtime variables: npx modelence@latest restart ${target}`);
  }
}

async function readDeclarations(): Promise<Record<string, EnvDeclaration> | null> {
  const spec = await readAppSpecFile();
  return spec ? (spec.env ?? {}) : null;
}
