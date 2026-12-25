import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { existsSync, promises as fs, readFileSync } from 'fs';
import { connect as netConnect, createServer } from 'net';
import { tmpdir } from 'os';
import { delimiter, dirname, join, normalize } from 'path';
import {
  APP_SPEC_FILE_NAME,
  isDockerfileService,
  getServices,
  type NodeServiceResource,
  type AppSpec,
  type EnvDeclaration,
} from './appSpec';
import { resolveDeployKind } from './deployKind';
import { prepareSpec } from './deploySpec';
import { quoteShellArg } from './devScript';
import { loadLocalEnv, type ProcessEnv } from './localEnv';
import { pageAssets } from './pageAssets';
import { listSourceFiles } from './source';

/*
  `modelence verify`: a local rehearsal of what Modelence Cloud does with
  modelence.config.json, so a wrong file fails here instead of after an
  upload and a remote build.

  It copies the files `modelence deploy` would upload into a temporary
  directory, runs the build commands there, starts the result through the
  latest @modelence/runtime — the container entrypoint — on a random PORT, and
  checks that the app answers on it and that the scripts and stylesheets of
  its home page load. The image itself is not reproduced: the
  local Node.js and tools are used.
*/

export interface VerifyOptions {
  timeout?: string;
  // The command that starts the runtime; tests replace it.
  runtimeCommand?: string[];
}

const RUNTIME_COMMAND = ['npx', '--yes', '@modelence/runtime@latest'];
// Includes the first `npx` download of the runtime.
const DEFAULT_TIMEOUT_SECONDS = 120;
const STOP_GRACE_MS = 5_000;
const PROBE_TIMEOUT_MS = 10_000;
const MAX_LISTED_ASSETS = 5;

export async function verify(options: VerifyOptions = {}): Promise<boolean> {
  const timeoutSeconds = Number(options.timeout ?? DEFAULT_TIMEOUT_SECONDS);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    throw new Error('--timeout must be a positive number of seconds.');
  }
  if (process.platform === 'win32') {
    throw new Error(
      'modelence verify needs a POSIX shell and process groups; run it on macOS, Linux or WSL.'
    );
  }
  const cwd = process.cwd();
  if ((await resolveDeployKind(cwd, {})).reason === 'modelence-dependency') {
    throw new Error(
      `No ${APP_SPEC_FILE_NAME} found. This Modelence app is deployed as a local build, which ` +
        `verify does not rehearse: run \`modelence build\` to check it, or add a ${APP_SPEC_FILE_NAME} ` +
        'to build it on Modelence Cloud.'
    );
  }
  const spec = await prepareSpec(cwd);
  const services = getServices(spec).map(([, resource]) => resource);
  if (services.length !== 1) {
    throw new Error(
      `${APP_SPEC_FILE_NAME} must describe exactly one service (found ${services.length}).`
    );
  }
  const resource = services[0];
  if (isDockerfileService(resource)) {
    throw new Error(
      'modelence verify rehearses Node.js services only. Check a Dockerfile service with ' +
        '`docker build` and `docker run -e PORT=<port> -p <port>:<port>`; see ' +
        'https://docs.modelence.com/deploy/dockerfile#verifying-the-build.'
    );
  }

  /*
    Build commands and the runtime run in process groups of their own, so a
    stop reaches everything they start; Ctrl+C or a SIGTERM from an agent is
    forwarded to them, and the temporary copy is still removed.
  */
  const run: Run = { stopChildren: new Set(), interrupted: false };
  const onSignal = () => {
    run.interrupted = true;
    for (const stopChild of run.stopChildren) {
      void stopChild();
    }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  let tempDir: string | undefined;
  try {
    // SIGKILL cannot run finally, so killing verify itself can leave this
    // copy in the OS temp directory.
    tempDir = await fs.mkdtemp(join(tmpdir(), 'modelence-verify-'));
    const workDir = join(tempDir, 'app');
    await copySource(cwd, workDir);
    const root = resource.root ?? '.';
    const appRoot = join(workDir, root);
    if (!existsSync(appRoot)) {
      return fail(
        `"root" is "${root}", but none of the uploaded files are in it, so the cloud build would have nothing to run in.`
      );
    }
    if (run.interrupted) {
      return fail('Interrupted.');
    }
    const env = await loadLocalEnv(cwd, process.env, join(cwd, root), { isolated: true });
    return await rehearse(
      resource,
      spec.env ?? {},
      env,
      appRoot,
      join(tempDir, 'app.pgid'),
      timeoutSeconds,
      options,
      run
    );
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }
}

interface Run {
  stopChildren: Set<() => Promise<void>>;
  interrupted: boolean;
}

async function rehearse(
  resource: NodeServiceResource,
  envDeclarations: NonNullable<AppSpec['env']>,
  env: ProcessEnv,
  appRoot: string,
  appGroupFile: string,
  timeoutSeconds: number,
  options: VerifyOptions,
  run: Run
): Promise<boolean> {
  const baseEnv = localEnv(env);
  // `env` is this shell plus the connected environment's values; the shell
  // alone tells which of the two a value came from.
  const shell = process.env;

  const buildValues = declaredValues(envDeclarations, 'build', env, shell);
  logPhaseEnv('build', envDeclarations, buildValues);
  const buildEnv = sanitizePath({ ...baseEnv, ...valuesOf(buildValues) });
  for (const command of resource.build?.commands ?? ['npm install']) {
    console.log(`\n$ ${command}`);
    // Checked right before every spawn: a signal between phases has no child
    // to reach, so the next one must not start.
    if (run.interrupted) {
      return fail('Interrupted.');
    }
    const result = await runToCompletion(command, appRoot, buildEnv, run);
    if (run.interrupted) {
      return fail('Interrupted.');
    }
    if (result !== 0) {
      return fail(
        typeof result === 'string'
          ? `Build command "${command}" was killed by ${result}.`
          : `Build command "${command}" exited with code ${result}.`
      );
    }
  }

  const port = await freePort();
  let appPort = await freePort();
  while (appPort === port) {
    appPort = await freePort();
  }
  const start = resource.start?.commands ?? [];
  // The runtime puts this shell in its own group. Record its PGID before
  // running any commands so we can still find the group if the shell exits.
  const startCommand =
    start.length > 0
      ? `printf '%s\\n' "$$" > ${quoteShellArg(appGroupFile)}\n${start.join(' && ')}`
      : null;
  const [command, ...args] = options.runtimeCommand ?? RUNTIME_COMMAND;
  const siteUrl = `http://localhost:${port}`;
  const runtimeValues: Record<string, SourcedValue> = {
    ...localDatabase(env, shell),
    ...declaredValues(envDeclarations, 'runtime', env, shell),
  };
  // Replaced below by this run's address, whatever the spec or env says.
  const declaredForRuntime = new Set(declaredFor(envDeclarations, 'runtime').map(([name]) => name));
  for (const name of SITE_URL_NAMES) {
    if (declaredForRuntime.has(name)) {
      runtimeValues[name] = { value: siteUrl, source: 'this run' };
    }
  }
  console.log(`\nStarting through @modelence/runtime on PORT=${port}`);
  logPhaseEnv('runtime', envDeclarations, runtimeValues);
  if (run.interrupted) {
    return fail('Interrupted.');
  }
  const app = spawn(command, args, {
    cwd: appRoot,
    env: sanitizePath({
      ...baseEnv,
      ...valuesOf(runtimeValues),
      PORT: String(port),
      MODELENCE_APP_PORT: String(appPort),
      // Longer than ours, so verify's own message explains a timeout.
      MODELENCE_APP_START_TIMEOUT: String(timeoutSeconds + 30),
      // Studio runs the start commands in order as one shell line.
      MODELENCE_WEB: JSON.stringify({
        start: startCommand,
        static: resource.static ?? [],
      }),
      SITE_URL: siteUrl,
      ROOT_URL: siteUrl,
    }),
    // No stdin, as in the cloud: a process group in the background that
    // reads the terminal would be stopped and never finish.
    stdio: ['ignore', 'inherit', 'inherit'],
    detached: true,
  });
  let spawnError: Error | null = null;
  const exited = new Promise<void>((resolve) => {
    app.once('exit', () => resolve());
    app.once('error', (error) => {
      spawnError = error;
      resolve();
    });
  });
  const stopApp = trackStop(run, app, exited, startCommand ? appGroupFile : undefined);

  let status: number | null;
  let assets: AssetResult[] = [];
  try {
    let hasExited = false;
    const opened = await Promise.race([
      waitForPort(port, timeoutSeconds * 1000, () => hasExited),
      exited.then(() => {
        hasExited = true;
        return false;
      }),
    ]);
    if (run.interrupted) {
      return fail('Interrupted.');
    }
    if (spawnError) {
      return fail(`Could not start "${command}": ${(spawnError as Error).message}`);
    }
    if (!opened) {
      if (app.exitCode !== null || app.signalCode !== null) {
        return fail(`The app exited (${app.exitCode ?? app.signalCode}) before answering on PORT.`);
      }
      return fail(
        `Nothing answered on 127.0.0.1:${port} within ${timeoutSeconds}s. The server must listen on ` +
          'process.env.PORT on all interfaces; a hard-coded port or a single address never receives traffic in the cloud.'
      );
    }

    const home = await getHome(port);
    status = home.status;
    if (home.html !== undefined) {
      const origin = `http://127.0.0.1:${port}`;
      assets = await Promise.all(
        pageAssets(home.html, [origin, siteUrl]).map((path) => probeAsset(origin, path))
      );
    }
  } finally {
    await stopApp();
    run.stopChildren.delete(stopApp);
  }
  if (run.interrupted) {
    return fail('Interrupted.');
  }
  if (status === null || status >= 500) {
    return fail(`GET / answered ${status ?? 'nothing'}. Check the output above.`);
  }
  console.log(`GET / -> ${status}`);
  const broken = assets.filter(({ problem }) => problem !== null);
  if (broken.length > 0) {
    const listed = broken
      .slice(0, MAX_LISTED_ASSETS)
      .map(({ path, problem }) => `  ${path} (${problem})`);
    if (broken.length > listed.length) {
      listed.push(`  and ${broken.length - listed.length} more`);
    }
    return fail(
      `The home page answers, but ${broken.length} of its ${assets.length} scripts and stylesheets did not load:\n` +
        `${listed.join('\n')}\n` +
        'Check where the build writes these files and what serves them.'
    );
  }
  if (assets.length > 0) {
    console.log(`Scripts and stylesheets of / that load: ${assets.length} of ${assets.length}`);
  }
  console.log(
    `\n✓ ${APP_SPEC_FILE_NAME} verified: the app builds and answers on PORT through the Modelence runtime.`
  );
  return true;
}

interface SourcedValue {
  value: string;
  source: 'committed' | 'shell' | 'connected environment' | 'this run';
}

// Verify points these at the local run, whatever the spec or env says.
const SITE_URL_NAMES = ['SITE_URL', 'ROOT_URL'];

function valuesOf(values: Record<string, SourcedValue>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([name, { value }]) => [name, value]));
}

// A value from `env` the shell does not have came from the connected environment.
function fromEnv(name: string, env: ProcessEnv, shell: ProcessEnv): SourcedValue | undefined {
  const value = env[name];
  if (value === undefined) {
    return undefined;
  }
  return { value, source: shell[name] !== undefined ? 'shell' : 'connected environment' };
}

// Declared values for one phase: committed literals win over the shell or
// connected environment. Managed-resource outputs reach the runtime only.
function declaredValues(
  declarations: NonNullable<AppSpec['env']>,
  scope: 'build' | 'runtime',
  env: ProcessEnv,
  shell: ProcessEnv
): Record<string, SourcedValue> {
  const values: Record<string, SourcedValue> = {};
  for (const [name, declaration] of declaredFor(declarations, scope)) {
    const committed = committedValue(declaration);
    const value =
      committed !== undefined
        ? { value: committed, source: 'committed' as const }
        : fromEnv(name, env, shell);
    if (value !== undefined) {
      values[name] = value;
    }
  }
  return values;
}

function declaredFor(
  declarations: NonNullable<AppSpec['env']>,
  scope: 'build' | 'runtime'
): [string, EnvDeclaration][] {
  return Object.entries(declarations).filter((entry): entry is [string, EnvDeclaration] => {
    const [name, declaration] = entry;
    if (!declaration || name === 'PORT' || name.startsWith('MODELENCE_')) {
      return false;
    }
    const scopes =
      declaration.type === 'resource' ? ['runtime'] : (declaration.scopes ?? ['runtime']);
    return scopes.includes(scope);
  });
}

function committedValue(declaration: EnvDeclaration | undefined): string | undefined {
  return declaration && declaration.type !== 'resource' ? declaration.value : undefined;
}

/*
  Lists what one phase gets, and from where, since `loadLocalEnv` fetches
  more than the declared names that are passed on. Values are never printed.
*/
function logPhaseEnv(
  scope: 'build' | 'runtime',
  declarations: NonNullable<AppSpec['env']>,
  values: Record<string, SourcedValue>
): void {
  const described = Object.keys(values)
    .sort()
    .map((name) => `${name} (${values[name].source})`);
  console.log(
    described.length > 0
      ? `The ${scope} gets ${described.join(', ')}.`
      : `The ${scope} gets no declared variables.`
  );
  const missing = declaredFor(declarations, scope)
    .map(([name]) => name)
    .filter((name) => !(name in values))
    .sort();
  if (missing.length > 0) {
    console.log(`Declared for the ${scope} but not set anywhere: ${missing.join(', ')}.`);
  }
}

// Copies the upload's file list into `dir`.
async function copySource(cwd: string, dir: string): Promise<void> {
  const listing = await listSourceFiles(cwd);
  for (const file of listing.files) {
    await fs.mkdir(dirname(join(dir, file)), { recursive: true });
    await fs.copyFile(join(cwd, file), join(dir, file));
  }
  for (const link of listing.symlinks) {
    await fs.mkdir(dirname(join(dir, link.path)), { recursive: true });
    await fs.symlink(link.target, join(dir, link.path));
  }
  console.log(
    `Copied the ${listing.files.length + listing.symlinks.length} files \`modelence deploy\` uploads to ${dir}`
  );
}

/*
  Only what the build and the app need to run on this machine, not the
  developer's whole shell: a variable the app reads without declaring it in
  "env" must fail here as it would in the cloud. A service token in the
  shell would also make the runtime fetch a real environment's variables.
*/
const PASSTHROUGH_ENV = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
];

function localEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    PASSTHROUGH_ENV.filter((name) => env[name]).map((name) => [name, env[name]])
  );
}

function sanitizePath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // npm scripts and npx add the original project's tools to PATH. They must
  // not mask missing dependencies in the isolated copy, including when PATH
  // is declared in the spec. Clean it after all phase values are merged.
  if (env.PATH === undefined) {
    return env;
  }
  return {
    ...env,
    PATH: env.PATH.split(delimiter)
      .filter((entry) => !/(^|\/)node_modules\/\.bin\/?$/.test(normalize(entry)))
      .join(delimiter),
  };
}

/*
  The cloud provisions the app's MongoDB. Here the shell's MONGODB_URI (or
  MONGO_URL) stands in for it or, when the project is connected, the
  connected environment's. That one is the environment's real database, not
  a local one, like the resource outputs (DATABASE_URL, REDIS_URL) in
  `declaredValues`: a start command that runs migrations runs them against
  it, as `modelence run` would. The shell is checked first under both names,
  so a local MONGO_URL is not replaced by the environment's MONGODB_URI.
*/
function localDatabase(env: ProcessEnv, shell: ProcessEnv): Record<string, SourcedValue> {
  const uri =
    fromEnv('MONGODB_URI', shell, shell) ??
    fromEnv('MONGO_URL', shell, shell) ??
    fromEnv('MONGODB_URI', env, shell) ??
    fromEnv('MONGO_URL', env, shell);
  return uri?.value ? { MONGODB_URI: uri, MONGO_URL: uri } : {};
}

async function runToCompletion(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  run: Run
): Promise<number | NodeJS.Signals> {
  const child = spawn('sh', ['-c', command], {
    cwd,
    env,
    stdio: ['ignore', 'inherit', 'inherit'],
    detached: true,
  });
  const exited = new Promise<number | NodeJS.Signals>((resolve) => {
    child.once('exit', (code, signal) => resolve(code ?? signal ?? 1));
    child.once('error', () => resolve(127));
  });
  const stopChild = trackStop(run, child, exited);
  try {
    return await exited;
  } finally {
    await stopChild();
    run.stopChildren.delete(stopChild);
  }
}

function trackStop(run: Run, child: ChildProcess, exited: Promise<unknown>, appGroupFile?: string) {
  // The interrupt handler and finally must share the same group snapshot.
  let stopping: Promise<void> | undefined;
  const stopChild = () => (stopping ??= stop(child, exited, appGroupFile));
  run.stopChildren.add(stopChild);
  return stopChild;
}

async function stop(
  child: ChildProcess,
  exited: Promise<unknown>,
  appGroupFile?: string
): Promise<void> {
  if (!child.pid || (!appGroupFile && !signalGroup(child.pid, 0))) {
    return;
  }
  // Capture detached groups before SIGTERM can orphan them. The runtime
  // may exit with the shell while the app is still draining or ignoring TERM.
  const table = readProcessTable();
  const groups = new Set(processGroupsBelow(child.pid, table));
  if (appGroupFile) {
    const appGroup = readAppGroup(appGroupFile);
    const ownGroup = table.find((row) => row.pid === process.pid)?.pgid;
    if (appGroup !== undefined && appGroup !== ownGroup && !groups.has(appGroup)) {
      groups.add(appGroup);
      signalGroup(appGroup, 'SIGTERM');
    }
  }
  signalGroup(child.pid, 'SIGTERM');
  const timer = setTimeout(() => {
    for (const group of groups) {
      signalGroup(group, 'SIGKILL');
    }
    groups.clear();
  }, STOP_GRACE_MS);
  try {
    await exited;
    while (groups.size > 0) {
      for (const group of groups) {
        if (!signalGroup(group, 0)) {
          groups.delete(group);
        }
      }
      if (groups.size > 0) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

function readAppGroup(file: string): number | undefined {
  try {
    const group = Number(readFileSync(file, 'utf8'));
    return Number.isSafeInteger(group) && group > 1 && group <= 0x7fffffff ? group : undefined;
  } catch {
    // The runtime can exit before it launches the start shell.
    return undefined;
  }
}

function signalGroup(group: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-group, signal);
    return true;
  } catch {
    return false;
  }
}

export function processGroupsBelow(pid: number, table = readProcessTable()): number[] {
  const own = table.find((row) => row.pid === process.pid)?.pgid;
  const groups = new Set<number>([pid]);
  const pending = [pid];
  while (pending.length > 0) {
    const parent = pending.pop();
    for (const row of table) {
      if (row.ppid === parent) {
        pending.push(row.pid);
        groups.add(row.pgid);
      }
    }
  }
  return [...groups].filter((group) => group > 1 && group !== own);
}

interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
}

// An empty table leaves only the child's own group to signal.
function readProcessTable(): ProcessRow[] {
  try {
    return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8' })
      .split('\n')
      .map((line) => line.trim().split(/\s+/).map(Number))
      .filter((fields) => fields.length === 3 && fields.every(Number.isInteger))
      .map(([pid, ppid, pgid]) => ({ pid, ppid, pgid }));
  } catch {
    return [];
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect(port, '127.0.0.1');
    const finish = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(1000, () => finish(false));
  });
}

async function waitForPort(
  port: number,
  timeoutMs: number,
  gaveUp: () => boolean
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!(await canConnect(port))) {
    if (gaveUp() || Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return true;
}

// `html` is set only for a page that loaded, whose assets can be checked.
async function getHome(port: number): Promise<{ status: number | null; html?: string }> {
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { Accept: 'text/html' },
      redirect: 'manual',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch {
    return { status: null };
  }
  const { status } = response;
  try {
    if (response.ok && isHtml(response)) {
      return { status, html: await response.text() };
    }
    await response.body?.cancel();
  } catch {
    // The app answered, which is what the status is for.
    console.log('GET / did not finish, so its scripts and stylesheets were not checked.');
  }
  return { status };
}

interface AssetResult {
  path: string;
  problem: string | null;
}

async function probeAsset(origin: string, path: string): Promise<AssetResult> {
  try {
    const response = await fetch(origin + path, {
      headers: { Accept: '*/*' },
      redirect: 'manual',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    // Read to the end: an aborted download is an error to some apps.
    const body = await response.text();
    if (response.status >= 400) {
      return { path, problem: String(response.status) };
    }
    // A catch-all route answers a missing file with the home page and a 200.
    // The type alone does not tell: Express sends generated scripts as HTML.
    const isPage = response.ok && isHtml(response) && /^\s*</.test(body);
    return { path, problem: isPage ? 'answered with an HTML page' : null };
  } catch {
    return { path, problem: 'no answer' };
  }
}

function isHtml(response: Response): boolean {
  return /^text\/html\b/i.test(response.headers.get('content-type') ?? '');
}

function fail(reason: string): false {
  console.log(`\n✗ Verification failed.\n${reason}`);
  return false;
}
