import { createWriteStream, promises as fs } from 'fs';
import { join } from 'path';
import archiver from 'archiver';
import { loadEnv, getProjectPath } from './config';
import { otherAppHosts, projectForHost, readProject } from './project';
import { packSource } from './source';
import { build } from './build';
import { prepareSpec } from './deploySpec';
import { describeDeployKind, resolveDeployKind } from './deployKind';
import {
  APP_SPEC_FILE_NAME,
  getServices,
  readAppSpecFile,
  ROLLOUT_DOCS_URL,
  type AppSpec,
} from './appSpec';
import { describeOtherHosts, describeTargetFlags, type CliTarget } from './deployTarget';
import { isAgentShell, isCI } from './terminal';
import type { AppRef, LoginAccess } from './authCache';
import { ActionRequiredError } from './actionRequired';
import {
  assertEnvTokenHost,
  resolveHost,
  resolveLogin,
  rememberApp,
  isUnauthorized,
  loginCovers,
  type ResolvedLogin,
  type Session,
} from './deploySession';
import {
  assertDeployConfirmed,
  describeEnvironmentChoice,
  NEVER_PICKS,
  NEW_PROJECT_ENV,
} from './deployEnvironment';
import { appRefFor } from './environmentSession';
import { prepareUpload, runDeploy, type UploadKind } from './deployUpload';
import { readSourceRevision } from './revision';
import { followDeploy } from './deployStatus';
import {
  describeDeployError,
  withStdoutOnStderr,
  type DeployOutcome,
  type DeployReport,
} from './deployReport';
import { printJson } from './output';
import {
  describeMissingAccess,
  requireAccess,
  signIn,
  signInAgain,
  SignInRequiredError,
} from './signIn';

/*
  `modelence deploy`: ship the current directory to a Modelence Cloud
  environment.

  Default path — any Node.js app: the source tree is uploaded and built
  remotely as the project's modelence.config.json describes. Studio resolves that
  file against the defaults of its runtime and nothing else. The CLI amends
  it in one case only: a Modelence framework app gets the MongoDB and
  Elastic it always needs when the file leaves them out (deploySpec.ts). `--prebuilt` keeps the historical
  Modelence path: build locally, upload .modelence/build — and so does a
  Modelence framework app that has no modelence.config.json, so projects that
  deployed before the file existed keep deploying unchanged (deployKind.ts).

  Target: named with --env, plus --app unless .modelence/project.json
  records the app. The environment is never remembered: project.json is
  committed, and the same code goes to several environments (staging,
  production), so a deploy must say which. A new project without --env goes
  to production; an app's deploy without it stops and lists the app's
  environments; a deploy in an agent's shell stops once for the user to
  confirm (deployEnvironment.ts).

  Login: the app's saved login (signIn.ts), approved once in the browser for
  the environments and access chosen there. With it, deploys run without a
  browser, which is what lets an agent deploy unattended. Without one, or
  with one not approved for changes to this environment, the sign-in comes
  before the build, so in an agent's shell, where the command stops at the
  link, nothing is built for nothing. Studio also checks the login against
  the target before the build (deployUpload.ts), which catches one that
  expired or was revoked since it was saved. A project with no app yet gets
  one picked (or created) on that page, and recorded.

  Studio refuses a deploy while a variable modelence.config.json requires
  has no value, naming them and the ways to set them: `env push` for values
  the agent has, `env request` for the rest, or --skip-env-check to deploy
  without them.

  CI: the browser is never opened. The token comes from MODELENCE_TOKEN, and
  a missing one fails at once instead of waiting for an approval nobody will
  give.

  Once started, the deploy is followed until it is live, so the exit code
  says how it went. Not in an agent's shell: an agent reads the output only
  when the command ends, so ten minutes of build would hold its whole
  session. There the command ends once the build has started, printing the
  deployment's page and the commands that check on it (--wait follows it
  anyway).
*/

export interface DeployOptions {
  app?: string;
  env?: string;
  host?: string;
  prebuilt?: boolean;
  skipEnvCheck?: boolean;
  // Rebuild and roll out every service, not only the ones that changed.
  rebuildAll?: boolean;
  // --size name=size, once per database or cache the deploy adds.
  size?: string[];
  // Follow the build until it is live; the default except in an agent's shell.
  wait?: boolean;
  // The user confirmed where the deploy goes (needed in an agent's shell).
  confirm?: boolean;
  // Accepted for released CLIs; confirms nothing.
  yes?: boolean;
  // Print the result as JSON on stdout, and everything else on stderr.
  json?: boolean;
}

export async function deploy(options: DeployOptions): Promise<void> {
  if (!options.json) {
    await runDeployCommand(options);
    return;
  }
  let report: DeployReport;
  try {
    report = await withStdoutOnStderr(() => runDeployCommand(options));
  } catch (error) {
    // Thrown on for the message on stderr and the exit code.
    printJson(describeDeployError(error));
    throw error;
  }
  printJson(report);
}

async function runDeployCommand(options: DeployOptions): Promise<DeployReport> {
  const sizes = parseSizes(options.size);
  const cwd = process.cwd();
  const host = await resolveHost(options.host, cwd);
  assertEnvTokenHost(options.host, host);
  const decision = await resolveDeployKind(cwd, options);
  const kind: UploadKind = decision.kind;
  const kindNote = describeDeployKind(decision);
  if (kindNote) {
    console.log(kindNote);
  }
  const savedProject = await readProject(cwd);
  const project = projectForHost(savedProject, host);
  // An app saved for another Studio doesn't apply here, but say so: an app
  // picker or a "pass --app" out of the blue would be a puzzle.
  const otherHosts = project.appId ? [] : otherAppHosts(savedProject, host);
  const app = appRefFor(options, project);
  const hasApp = Boolean(app.appId || app.appAlias);
  const ci = isCI();
  const canSignIn = !ci && !process.env.MODELENCE_TOKEN;
  if (!hasApp && !canSignIn) {
    throw new Error(nonInteractiveMessage(Boolean(process.env.MODELENCE_TOKEN), otherHosts));
  }
  if (!hasApp && otherHosts.length > 0) {
    console.log(
      `Note: ${describeOtherHosts(otherHosts)} Pick the app for ${host} in the browser, or pass --host to deploy there.`
    );
  }

  // A missing or invalid modelence.config.json stops here, before anyone is
  // asked to sign in. A --prebuilt deploy still sends the file when there is
  // one, for its variable declarations.
  const spec: AppSpec | undefined =
    kind === 'bundle' ? ((await readAppSpecFile(cwd)) ?? undefined) : await prepareSpec(cwd);
  const services = getDeclaredServices(kind, spec);

  if (!options.env && hasApp) {
    await stopWithEnvironmentChoice(host, { app, canSignIn, otherHosts, services });
  }
  const envAlias = options.env ?? NEW_PROJECT_ENV;
  if (!options.env) {
    console.log(`No --env given: this new project deploys to ${envAlias}.`);
  }
  // Before the stop for confirmation, so an agent has it to tell the user.
  if (kind === 'source' && spec) {
    warnAboutRecreate(spec);
  }
  assertDeployConfirmed(envAlias, options, app);

  const login = await ensureLogin(host, { app, envAlias, canSignIn, otherHosts, services });
  const appId = app.appId ?? login.appId;
  // Also drops the environment earlier CLIs saved next to the app.
  if (login.appId && (!project.appId || project.appId === login.appId)) {
    await rememberApp(login.appId, host);
  }
  const target = deployTarget(app, appId, envAlias);
  const session: Session = { host, token: login.token };
  const renewSession = sessionRenewal(session, { app, appId, envAlias, canSignIn, ci, services });
  // Before the build, so a login Studio refuses, or a missing environment, costs no build.
  const environmentId = await withRenewal(renewSession, () =>
    prepareUpload({ session, target, kind })
  );

  // Before the build and archive are written into the project.
  const revision = await readSourceRevision(cwd);
  const archivePath = join(cwd, '.modelence', 'tmp', `${kind}.zip`);
  if (kind === 'bundle') {
    await loadEnv();
    await build();
    await createBundle(archivePath);
  } else {
    reportPackedSource(await packSource(cwd, archivePath));
  }

  try {
    const started = await withRenewal(renewSession, () =>
      runDeploy({
        session,
        target,
        kind,
        environmentId,
        archivePath,
        spec,
        checkEnv: !options.skipEnvCheck,
        rebuildAll: options.rebuildAll ?? false,
        sizes,
        revision,
      })
    );
    // What Studio starts a build as, until a poll says more.
    const notWatched: DeployOutcome = {
      status: started.approval ? 'approval-pending' : 'build-pending',
      siteUrl: null,
      errors: [],
    };
    if (started.buildId) {
      const { buildId } = started;
      const checks = describeChecks(buildId, options, envAlias);
      if (!(options.wait ?? !isAgentShell())) {
        console.log(
          [
            started.approval
              ? 'The deploy starts once it is approved; this command does not wait for that.'
              : 'The deploy runs on in Modelence Cloud; this command does not wait for it.',
            ...checks,
            'Do not deploy again to check on it: that starts another build.',
          ].join('\n')
        );
        return { ...started, ...notWatched };
      }
      const outcome = await followDeploy(
        session,
        () =>
          renewSession({ buildId }).catch((error: unknown) =>
            explainRunningBuild(error, buildId, checks)
          ),
        started.environmentId,
        buildId
      );
      return { ...started, ...outcome };
    }
    return { ...started, ...notWatched };
  } finally {
    await fs.rm(archivePath, { force: true });
  }
}

// `buildId` once the deploy has started: the refusal then says it keeps running.
type RenewSession = (options: {
  reason?: string;
  access?: LoginAccess;
  buildId?: string;
}) => Promise<void>;

/*
  Studio rejected the login: it expired, was revoked, or doesn't cover this
  environment (or only reads it). Sign in once more, into the session every
  later request reads its token from. The app as the next run names it, so
  a sign-in left pending here is the one that run collects, and the declared
  services, so an environment created on this page is sized like on the first.
*/
function sessionRenewal(
  session: Session,
  {
    app,
    appId,
    envAlias,
    canSignIn,
    ci,
    services,
  }: {
    app: AppRef;
    appId?: string;
    envAlias: string;
    canSignIn: boolean;
    ci: boolean;
    services?: string[];
  }
): RenewSession {
  return async ({ reason, access, buildId }) => {
    const login = await signInAgain(session.host, {
      app: app.appId || app.appAlias ? app : { appId },
      envAlias,
      services,
      canSignIn,
      reason,
      refusal: describeRenewalRefusal(ci, buildId),
    });
    session.token = (
      access ? requireAccess(login, envAlias, access, { canCreate: true }) : login
    ).token;
  };
}

/*
  Where nobody can sign in: in CI, or with MODELENCE_TOKEN set. Before the
  build a refused request started nothing; once it runs, it keeps running.
*/
function describeRenewalRefusal(ci: boolean, buildId: string | undefined): string {
  const who = ci ? 'CI deploys' : 'Deploys with MODELENCE_TOKEN set';
  const outcome = buildId
    ? `The deploy already started (build ${buildId}) and keeps running; check the dashboard.`
    : 'Nothing was deployed.';
  return `${who} never sign in again in the browser. Set a MODELENCE_TOKEN that covers this environment. ${outcome}`;
}

/*
  A step Studio refused the login for runs once more, after signing in
  again. Never a deploy twice: a refused request started nothing.
*/
async function withRenewal<T>(renewSession: RenewSession, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (!isUnauthorized(error)) {
      throw error;
    }
    await renewSession({
      reason: error instanceof Error ? error.message : undefined,
      access: 'write',
    });
    return await step();
  }
}

interface LoginContext {
  app: AppRef;
  canSignIn: boolean;
  otherHosts: string[];
  services?: string[];
}

/*
  The app's deploy without --env: names its environments and stops, before
  anything is built. They come from the saved login, or from a sign-in
  when there is none; the next deploy needs that login anyway.
*/
async function stopWithEnvironmentChoice(
  host: string,
  { app, canSignIn, otherHosts, services }: LoginContext
): Promise<never> {
  const saved = await resolveLogin(host, app);
  if (saved && !saved.environments) {
    // MODELENCE_TOKEN: only Studio knows what it covers.
    throw new Error(`Pass --env <environment> to say where to deploy. ${NEVER_PICKS}`);
  }
  if (saved?.environments) {
    throw new ActionRequiredError(describeEnvironmentChoice(saved.environments));
  }
  if (!canSignIn) {
    throw new Error(nonInteractiveMessage(false, otherHosts));
  }
  const login = await signIn(host, { app, services });
  throw new ActionRequiredError(describeEnvironmentChoice(login.environments));
}

/*
  The saved login when it was approved for changes to this environment;
  otherwise a sign-in, before anything is built, where the page offers to
  add the environment (or create it) and allow changes there. A saved
  login Studio no longer accepts is found out by prepareUpload, still
  before the build, which then collects a sign-in left waiting.
*/
async function ensureLogin(
  host: string,
  { app, envAlias, canSignIn, otherHosts, services }: LoginContext & { envAlias: string }
): Promise<ResolvedLogin> {
  const saved = await resolveLogin(host, app);
  const covered = saved && loginCovers(saved, envAlias, 'write');
  if (covered) {
    return saved;
  }
  if (!canSignIn) {
    throw new Error(nonInteractiveMessage(false, otherHosts));
  }
  if (saved && !covered) {
    process.stderr.write(
      `${describeMissingAccess(saved.environments, envAlias)} Signing in again.\n`
    );
  }
  const login = await signIn(host, { app, envAlias, services });
  return requireAccess(login, envAlias, 'write', { canCreate: true });
}

function deployTarget(app: AppRef, appId: string | undefined, envAlias: string): CliTarget {
  if (app.appAlias) {
    return { appAlias: app.appAlias, envAlias };
  }
  if (appId) {
    return { appId, envAlias };
  }
  // Without an app, the login comes from a sign-in, which always names one.
  throw new Error('No app to deploy to. Pass --app.');
}

/*
  The login stopped working while a build runs. Running the same command
  again, as a sign-in normally asks, would start a second deploy of the same
  code, so the message says to follow this one instead. A stop for the
  person, not a failure: the deploy goes on.
*/
function explainRunningBuild(error: unknown, buildId: string, checks: string[]): never {
  if (!(error instanceof SignInRequiredError)) {
    throw error;
  }
  throw new ActionRequiredError(
    [
      `The deploy already started (build ${buildId}) and keeps running; do not deploy again.`,
      `Sign in at ${error.verificationUrl}, then:`,
      ...checks,
    ].join('\n')
  );
}

/*
  The commands that tell how a deploy that started is going, aimed at the
  same app, environment and Studio as the deploy itself.
*/
function describeChecks(
  buildId: string,
  { app, host }: Pick<DeployOptions, 'app' | 'host'>,
  envAlias: string
): string[] {
  const target = describeTargetFlags({ app, env: envAlias, host });
  return [
    `Check on it: npx modelence@latest builds logs ${buildId} ${target} --lines 30`,
    '  It is done once the status there is deploy-completed, build-failed or deploy-failed.',
    `Once it is live, npx modelence@latest status ${target} shows its URL.`,
  ];
}

function nonInteractiveMessage(hasToken: boolean, otherHosts: string[]): string {
  const hostNote =
    otherHosts.length > 0
      ? ` Note: ${describeOtherHosts(otherHosts)} Pass --host to deploy there.`
      : '';
  if (hasToken) {
    return `CI deploys never open the browser to pick the app. Pass --app, or record the app in .modelence/project.json.${hostNote}`;
  }
  return `CI deploys never open the browser to sign in. Set MODELENCE_TOKEN.${hostNote}`;
}

const LISTED_PATHS_LIMIT = 10;

function formatPaths(paths: string[]): string {
  const shown = paths.slice(0, LISTED_PATHS_LIMIT).join(', ');
  const more = paths.length - LISTED_PATHS_LIMIT;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

// What went into the upload and, by name, everything that did not or that
// might surprise: the cloud build sees only what is listed as packed.
function reportPackedSource(packed: Awaited<ReturnType<typeof packSource>>): void {
  console.log(
    `Packed ${packed.fileCount} files (${formatMb(packed.sizeBytes)})` +
      (packed.usedGit ? ' from git' : '; not a git repository, so only default exclusions applied')
  );
  if (packed.excludedFiles.length > 0) {
    console.log(
      `Not uploaded (local, generated or credentials; store secrets in the target environment): ${formatPaths(packed.excludedFiles)}`
    );
  }
  if (packed.committedEnvFiles.length > 0) {
    console.log(
      `Uploaded environment files committed to git: ${formatPaths(packed.committedEnvFiles)}`
    );
  }
  for (const { path, reason } of packed.skipped) {
    console.warn(`Warning: ${path} is not uploaded (${reason}).`);
  }
}

function formatMb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

// The historical --prebuilt bundle: build output plus the manifests the
// container needs to install production dependencies.
async function createBundle(bundlePath: string) {
  await fs.rm(bundlePath, { force: true });
  console.log('Creating deployment bundle...');
  await fs.mkdir(join(bundlePath, '..'), { recursive: true });

  const output = createWriteStream(bundlePath);
  const archive = archiver('zip', { zlib: { level: 9 } });
  const archiveComplete = new Promise<void>((resolve, reject) => {
    output.on('close', resolve);
    output.on('error', reject);
    archive.on('error', reject);
  });
  archive.pipe(output);

  const bundleFiles = [
    'package.json',
    'package-lock.json',
    'next.config.js',
    'next.config.ts',
    'modelence.config.ts',
  ];
  const bundleDirs = ['public', 'server', 'scripts', join('.modelence', 'build'), '.next'];

  for (const file of bundleFiles) {
    if (await pathExists(getProjectPath(file))) {
      archive.file(getProjectPath(file), { name: file });
    }
  }
  for (const dir of bundleDirs) {
    if (await pathExists(getProjectPath(dir))) {
      archive.directory(getProjectPath(dir), dir);
    }
  }

  await archive.finalize();
  await archiveComplete;

  const stats = await fs.stat(bundlePath);
  console.log(`Deployment bundle created (${formatMb(stats.size)})`);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await fs.access(path);
    return true;
  } catch {
    return false;
  }
}

/*
  The sign-in page sizes a new environment for these. Studio builds a
  --prebuilt bundle as one service whatever the file declares, so a bundle
  sends none and the page counts one container.
*/
function getDeclaredServices(kind: UploadKind, spec: AppSpec | undefined): string[] | undefined {
  return kind === 'source' && spec ? getServices(spec).map(([name]) => name) : undefined;
}

/*
  "recreate" is for the rare process that can't run twice at the same moment,
  but coding agents set it on ordinary web services, which then go down on
  every deploy. The deploy still runs: the setting is valid.
*/
function warnAboutRecreate(spec: AppSpec): void {
  const names = getServices(spec)
    .filter(([, service]) => service.rollout === 'recreate')
    .map(([name]) => `"${name}"`);
  if (names.length === 0) {
    return;
  }
  console.warn(
    [
      '',
      `WARNING: DOWNTIME ON EVERY DEPLOY for ${names.join(', ')}`,
      `${APP_SPEC_FILE_NAME} sets "rollout": "recreate", which stops all of a service's containers before new ones start. The service goes down on every deploy and every restart.`,
      'This is not recommended, and never right for a service that takes web traffic. Remove "rollout" to deploy without downtime, unless the process breaks when two copies run at the same moment.',
      'Coding agents: tell the user about this downtime and get their agreement before deploying.',
      `See ${ROLLOUT_DOCS_URL}`,
      '',
    ].join('\n')
  );
}

// `--size main-db=postgres-free` values, checked before anything is uploaded.
export function parseSizes(values: string[] | undefined): Record<string, string> | undefined {
  if (!values || values.length === 0) {
    return undefined;
  }
  const sizes: Record<string, string> = {};
  for (const value of values) {
    const separator = value.indexOf('=');
    const name = separator === -1 ? '' : value.slice(0, separator).trim();
    const size = separator === -1 ? '' : value.slice(separator + 1).trim();
    if (!name || !size) {
      throw new Error(
        `--size ${value}: use --size <name>=<size>, e.g. --size main-db=postgres-free`
      );
    }
    if (name in sizes) {
      throw new Error(`--size ${value}: "${name}" already has a size`);
    }
    sizes[name] = size;
  }
  return sizes;
}
