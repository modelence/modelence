import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'dotenv';
import { setup } from './setup';

vi.mock('readline', () => ({
  createInterface: () => ({
    question: (_question: string, answer: (value: string) => void) => answer('y'),
    close: () => {},
  }),
}));

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'modelence-setup-'));
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const config = { environmentId: 'env1', serviceToken: 'token1', containerId: 'container1' };
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(config)));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

it.each([
  ['JSON', `CREDENTIALS='{"type":"service_account"}'`],
  ['JSON with an escaped newline', String.raw`CREDENTIALS='{"key":"BEGIN\nabc"}'`],
  ['every kind of quote', 'QUOTES=a"b\'c`d'],
  ['several lines', 'KEY="first\nsecond"'],
  ['a trailing backslash', String.raw`FOLDER='C:\data\'`],
])('keeps %s when setup runs again', async (_name, line) => {
  const path = join(dir, '.modelence.env');
  await writeFile(path, `${line}\nCOLOR="#fff"\n`);
  const before = parse(await readFile(path, 'utf8'));

  await setup({ token: 'setup-token', host: 'https://studio.example' });
  await setup({ token: 'setup-token', host: 'https://studio.example' });

  const after = parse(await readFile(path, 'utf8'));
  expect(after).toMatchObject({ ...before, MODELENCE_SERVICE_TOKEN: 'token1' });
});
