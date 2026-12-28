import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deploy, parseSizes } from './deploy';
import { authenticateCli, pollForToken, startSignIn } from './auth';
import { writeLogin } from './authCache';
import { StudioApiError, studioRequest } from './studioApi';
import { followDeploy, waitForEnvironmentReady } from './deployStatus';
import { build } from './build';
import { getProjectPath } from './config';
import { SignInRequiredError } from './signIn';
import { ActionRequiredError } from './actionRequired';
import { DeployConfirmationError } from './deployEnvironment';
import { canWaitForSignIn, isAgentShell, isCI } from './terminal';

vi.mock('./auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./auth')>()),
  authenticateCli: vi.fn(),
  startSignIn: vi.fn(),
  pollForToken: vi.fn(),
}));
vi.mock('./build', () => ({ build: vi.fn() }));
vi.mock('./terminal', () => ({ isCI: vi.fn(), canWaitForSignIn: vi.fn(), isAgentShell: vi.fn() }));
vi.mock('./config', () => ({ loadEnv: vi.fn(), getProjectPath: vi.fn() }));
vi.mock('./studioApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./studioApi')>()),
  studioRequest: vi.fn(),
}));

const request = vi.mocked(studioRequest);
const options = { host: 'https://studio.example', app: 'app', env: 'prod' };
const spec = {
  resources: {
    app: {
      type: 'service',
      build: { commands: ['npm ci'] },
      start: { commands: ['node server.js'] },
    },
  },
};
type Access = 'read' | 'write';
const defaultEnvironments: [string, Access][] = [
  ['prod', 'write'],
  ['staging', 'write'],
];
// What the sign-in page approved: the app, and access to its environments.
const signedIn = (token: string, environments = defaultEnvironments) => ({
  token,
  login: {
    appId: 'app-id',
    appAlias: 'app',
    environments: environments.map(([alias, access]) => ({ id: `${alias}-id`, alias, access })),
  },
});
const completed = {
  status: 'deploy-completed',
  logs: [],
  logCursor: null,
  errors: [],
  rolloutProgress: null,
  siteUrl: 'https://site.example',
};
let dir: string;
let project: string;
let upload: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  vi.resetAllMocks();
  dir = await mkdtemp(join(tmpdir(), 'modelence-deploy-'));
  project = join(dir, 'project');
  await mkdir(project);
  await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'app' }));
  await writeFile(join(project, 'modelence.config.json'), JSON.stringify(spec));
  vi.spyOn(process, 'cwd').mockReturnValue(project);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.stubEnv('MODELENCE_TOKEN', 'original-token');
  vi.stubEnv('MODELENCE_HOME', join(dir, 'auth'));
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.mocked(authenticateCli).mockResolvedValue(signedIn('browser-token'));
  vi.mocked(startSignIn).mockResolvedValue({
    code: 'ABCD-2345',
    verificationUrl: 'https://studio.example/cli/auth/verify?code=ABCD-2345',
    codeVerifier: 'secret',
  });
  vi.mocked(isCI).mockReturnValue(false);
  vi.mocked(canWaitForSignIn).mockReturnValue(true);
  upload = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  vi.stubGlobal('fetch', upload);
  request.mockImplementation(async (_host, path) => {
    if (path === '/api/upload-bundle')
      return {
        uploadUrl: 'https://upload.example/source',
        bundleName: 'source.zip',
        appAlias: 'app',
        envAlias: 'prod',
        environmentId: 'env-id',
      };
    if (path === '/api/environment/status') return { status: 'ready' };
    if (path === '/api/deploy')
      return {
        deploymentUrl: 'https://studio.example/build',
        appAlias: 'app',
        envAlias: 'prod',
        environmentId: 'env-id',
        buildId: 'build-id',
      };
    if (path === '/api/deploy/status') return completed;
    throw new Error(`Unexpected route ${path}`);
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  process.exitCode = 0;
  await rm(dir, { recursive: true, force: true });
});

describe('deploy orchestration', () => {
  it('uploads a readable file-backed archive, starts once, follows the build, and cleans up', async () => {
    upload.mockImplementation(async (_url, init: RequestInit) => {
      expect(init.body).toBeInstanceOf(Blob);
      const bytes = new Uint8Array(await (init.body as Blob).arrayBuffer());
      expect([...bytes.slice(0, 2)]).toEqual([80, 75]); // ZIP signature
      return new Response(null, { status: 200 });
    });
    await deploy(options);
    expect(request.mock.calls.filter(([, path]) => path === '/api/deploy')).toHaveLength(1);
    expect(request).toHaveBeenCalledWith(
      options.host,
      '/api/deploy/status',
      expect.objectContaining({
        query: { environmentId: 'env-id', buildId: 'build-id' },
      })
    );
    await expect(access(join(project, '.modelence/tmp/source.zip'))).rejects.toThrow();
  });

  it('sends modelence.config.json as the spec and nothing else about the project', async () => {
    await deploy(options);
    const [, , args] = request.mock.calls.find(([, path]) => path === '/api/deploy')!;
    expect(args?.body).toEqual({
      environmentId: 'env-id',
      bundleName: 'source.zip',
      kind: 'source',
      spec,
      checkEnv: true,
    });
    expect(args?.body).not.toHaveProperty('overrides');
    expect(args?.body).not.toHaveProperty('detected');
  });

  it('sends the package.json version with the deploy', async () => {
    await writeFile(
      join(project, 'package.json'),
      JSON.stringify({ name: 'app', version: '1.2.3' })
    );
    await deploy(options);
    const [, , args] = request.mock.calls.find(([, path]) => path === '/api/deploy')!;
    expect(args?.body).toMatchObject({ appVersion: '1.2.3' });
  });

  it('names the files left out of the upload', async () => {
    await writeFile(join(project, '.env'), 'SECRET=1');
    await deploy(options);
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/^Not uploaded .*: \.env$/));
  });

  it('stops before signing in or uploading when modelence.config.json is missing', async () => {
    await rm(join(project, 'modelence.config.json'));
    vi.stubEnv('MODELENCE_TOKEN', '');
    await expect(deploy(options)).rejects.toThrow('modelence.config.json not found in');
    expect(authenticateCli).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    await expect(access(join(project, '.modelence/tmp/source.zip'))).rejects.toThrow();
  });

  it('keeps the historical bundle path for a Modelence app without modelence.config.json', async () => {
    await rm(join(project, 'modelence.config.json'));
    await writeFile(
      join(project, 'package.json'),
      JSON.stringify({ name: 'app', dependencies: { modelence: '^0.25.0' } })
    );
    vi.mocked(getProjectPath).mockImplementation((...parts: string[]) => join(project, ...parts));
    await deploy(options);
    expect(build).toHaveBeenCalledTimes(1);
    const [, , uploadArgs] = request.mock.calls.find(([, path]) => path === '/api/upload-bundle')!;
    expect(uploadArgs?.body).toMatchObject({ kind: 'bundle' });
    const [, , deployArgs] = request.mock.calls.find(([, path]) => path === '/api/deploy')!;
    expect(deployArgs?.body).toMatchObject({ kind: 'bundle' });
    expect((deployArgs?.body as { spec?: unknown })?.spec).toBeUndefined();
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('built locally and uploaded as before')
    );
  });

  // Its declarations are what Studio checks for values.
  it('sends modelence.config.json with a --prebuilt deploy too', async () => {
    const declared = {
      $schema: 'https://cloud.modelence.com/schema/modelence.config.json?version=2',
      ...spec,
      env: { DATABASE_URL: { type: 'secret' } },
    };
    await writeFile(join(project, 'modelence.config.json'), JSON.stringify(declared));
    vi.mocked(getProjectPath).mockImplementation((...parts: string[]) => join(project, ...parts));
    await deploy({ ...options, prebuilt: true });
    const [, , deployArgs] = request.mock.calls.find(([, path]) => path === '/api/deploy')!;
    expect(deployArgs?.body).toMatchObject({ kind: 'bundle', spec: declared });
  });

  describe('with "rollout": "recreate"', () => {
    const recreate = {
      resources: {
        web: { ...spec.resources.app, rollout: 'overlap' },
        bot: { type: 'service', dockerfile: 'Dockerfile', rollout: 'recreate' },
      },
    };
    const warning = expect.stringContaining('WARNING: DOWNTIME ON EVERY DEPLOY for "bot"\n');

    beforeEach(async () => {
      await writeFile(join(project, 'modelence.config.json'), JSON.stringify(recreate));
      vi.mocked(getProjectPath).mockImplementation((...parts: string[]) => join(project, ...parts));
    });

    it('warns about the downtime, naming only those services, and still deploys', async () => {
      await deploy(options);
      expect(console.warn).toHaveBeenCalledWith(warning);
      expect(request.mock.calls.some(([, path]) => path === '/api/deploy')).toBe(true);
    });

    it('warns an agent before it stops for the user to confirm', async () => {
      vi.mocked(isAgentShell).mockReturnValue(true);
      await expect(deploy(options)).rejects.toThrow(DeployConfirmationError);
      expect(console.warn).toHaveBeenCalledWith(warning);
      expect(request).not.toHaveBeenCalled();
    });

    // Studio runs a bundle as one container, whatever the file declares.
    it('does not warn for a --prebuilt deploy', async () => {
      await deploy({ ...options, prebuilt: true });
      expect(console.warn).not.toHaveBeenCalledWith(warning);
    });
  });

  it('does not warn about downtime with the default rollout', async () => {
    await deploy(options);
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('DOWNTIME'));
  });

  // The page sizes a new environment for every service; a database isn't one.
  it('sends the declared services to the sign-in page', async () => {
    vi.stubEnv('MODELENCE_TOKEN', '');
    const declared = {
      resources: {
        ...spec.resources,
        worker: { type: 'service', dockerfile: 'Dockerfile' },
        db: { type: 'postgres' },
        // Platform resources run no container, so the picker never sizes one for them.
        mongo: { type: 'mongodb' },
        metrics: { type: 'elastic' },
      },
    };
    await writeFile(join(project, 'modelence.config.json'), JSON.stringify(declared));
    await deploy(options);
    expect(authenticateCli).toHaveBeenCalledWith(
      options.host,
      expect.objectContaining({ purpose: 'cli', services: ['app', 'worker'] })
    );
  });

  // Studio runs a bundle as one container, whatever the file declares.
  it('sends no services to the sign-in page for a --prebuilt deploy', async () => {
    vi.stubEnv('MODELENCE_TOKEN', '');
    const declared = {
      resources: { ...spec.resources, worker: { type: 'service', dockerfile: 'Dockerfile' } },
    };
    await writeFile(join(project, 'modelence.config.json'), JSON.stringify(declared));
    vi.mocked(getProjectPath).mockImplementation((...parts: string[]) => join(project, ...parts));
    await deploy({ ...options, prebuilt: true });
    expect(vi.mocked(authenticateCli).mock.calls[0][1]?.services).toBeUndefined();
  });

  it('signs in again once when Studio says the login does not cover the target', async () => {
    vi.stubEnv('MODELENCE_TOKEN', '');
    vi.mocked(authenticateCli)
      .mockResolvedValueOnce(signedIn('browser-token'))
      .mockResolvedValueOnce(signedIn('refreshed-token'));
    const reason = 'This login does not cover app/prod. Sign in again to add it.';
    request.mockRejectedValueOnce(new StudioApiError(reason, 401));
    await deploy(options);
    expect(authenticateCli).toHaveBeenCalledTimes(2);
    // The app as the command named it, so a sign-in left pending is found by the next run.
    expect(vi.mocked(authenticateCli).mock.calls[1][1]).toEqual({
      purpose: 'cli',
      appId: undefined,
      services: ['app'],
      hint: { appAlias: 'app', envAlias: 'prod' },
    });
    expect(process.stderr.write).toHaveBeenCalledWith(`${reason} Signing in again.\n`);
    expect(request.mock.calls.filter(([, path]) => path === '/api/deploy')).toHaveLength(1);
    expect(request).toHaveBeenCalledWith(
      options.host,
      '/api/upload-bundle',
      expect.objectContaining({ token: 'refreshed-token' })
    );
  });

  // The page may create the environment on this sign-in too, so it sizes it the same way.
  it('sends the declared services when it signs in again', async () => {
    vi.stubEnv('MODELENCE_TOKEN', '');
    const declared = {
      resources: { ...spec.resources, worker: { type: 'service', dockerfile: 'Dockerfile' } },
    };
    await writeFile(join(project, 'modelence.config.json'), JSON.stringify(declared));
    vi.mocked(authenticateCli)
      .mockResolvedValueOnce(signedIn('browser-token'))
      .mockResolvedValueOnce(signedIn('refreshed-token'));
    request.mockRejectedValueOnce(new StudioApiError('Expired', 401));
    await deploy(options);
    expect(vi.mocked(authenticateCli).mock.calls[1][1]).toMatchObject({
      services: ['app', 'worker'],
    });
  });

  // Not only CI: a local MODELENCE_TOKEN never signs in again either.
  it('names MODELENCE_TOKEN when a local token is rejected before the build', async () => {
    request.mockRejectedValueOnce(new StudioApiError('Expired', 401));
    const failure = deploy(options);
    await expect(failure).rejects.toThrow(
      'Expired Deploys with MODELENCE_TOKEN set never sign in again in the browser. ' +
        'Set a MODELENCE_TOKEN that covers this environment. Nothing was deployed.'
    );
    await expect(failure).rejects.not.toThrow(/already started/);
    expect(authenticateCli).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it('resumes polling after authorization expires without starting another build', async () => {
    vi.stubEnv('MODELENCE_TOKEN', '');
    vi.mocked(authenticateCli)
      .mockResolvedValueOnce(signedIn('browser-token'))
      .mockResolvedValueOnce(signedIn('refreshed-token'));
    const original = request.getMockImplementation()!;
    let polls = 0;
    request.mockImplementation(async (host, path, args) => {
      if (path === '/api/deploy/status' && polls++ === 0) throw new StudioApiError('Expired', 401);
      return original(host, path, args);
    });
    await deploy(options);
    expect(authenticateCli).toHaveBeenCalledTimes(2);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.filter(([, path]) => path === '/api/deploy')).toHaveLength(1);
    expect(request).toHaveBeenLastCalledWith(
      options.host,
      '/api/deploy/status',
      expect.objectContaining({ token: 'refreshed-token' })
    );
  });

  it('does not start a deployment when the source upload fails', async () => {
    upload.mockResolvedValue(new Response(null, { status: 500, statusText: 'Upload failed' }));
    await expect(deploy(options)).rejects.toThrow('Failed to upload');
    expect(request.mock.calls.some(([, path]) => path === '/api/deploy')).toBe(false);
    await expect(access(join(project, '.modelence/tmp/source.zip'))).rejects.toThrow();
  });

  it('signs the upload URL again after waiting for the environment to provision', async () => {
    const original = request.getMockImplementation()!;
    let statusCalls = 0;
    let urls = 0;
    request.mockImplementation(async (host, path, args) => {
      if (path === '/api/environment/status') {
        return { status: statusCalls++ === 0 ? 'provisioning' : 'ready' };
      }
      if (path === '/api/upload-bundle') {
        return {
          uploadUrl: `https://upload.example/source?sig=${urls++}`,
          bundleName: 'source.zip',
          appAlias: 'app',
          envAlias: 'prod',
          environmentId: 'env-id',
        };
      }
      return original(host, path, args);
    });
    await deploy(options);
    // Once before the build to check the login and resolve the target, once after the wait.
    expect(request.mock.calls.filter(([, path]) => path === '/api/upload-bundle')).toHaveLength(2);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0][0]).toBe('https://upload.example/source?sig=1');
  });

  // The first URL lasts minutes, which a long build can outlast.
  it('signs the upload URL before the build and again after it', async () => {
    const order: string[] = [];
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (host, path, args) => {
      order.push(path);
      return original(host, path, args);
    });
    vi.mocked(console.log).mockImplementation((line: unknown) => {
      if (String(line).startsWith('Packed ')) order.push('packed');
    });
    await deploy(options);
    expect(order.slice(0, 4)).toEqual([
      '/api/upload-bundle',
      'packed',
      '/api/environment/status',
      '/api/upload-bundle',
    ]);
  });

  // A refused login or a missing environment costs no build.
  it('builds nothing when Studio refuses the target before the build', async () => {
    vi.mocked(isCI).mockReturnValue(true);
    request.mockRejectedValueOnce(new StudioApiError('No environment prod in app', 404, true));
    await expect(deploy(options)).rejects.toThrow('No environment prod in app');
    expect(console.log).not.toHaveBeenCalledWith(expect.stringMatching(/^Packed /));
    expect(upload).not.toHaveBeenCalled();
  });

  it('reports the storage error code when an upload is rejected', async () => {
    upload.mockResolvedValue(
      new Response(
        '<?xml version="1.0"?><Error><Code>AccessDenied</Code>' +
          '<Message>Request has expired</Message></Error>',
        { status: 403, statusText: 'Forbidden' }
      )
    );
    await expect(deploy(options)).rejects.toThrow(
      'Failed to upload: Forbidden (AccessDenied: Request has expired)'
    );
  });

  it('cleans up the archive when browser authentication fails', async () => {
    vi.stubEnv('MODELENCE_TOKEN', '');
    vi.mocked(authenticateCli).mockRejectedValue(new Error('Authentication timed out'));
    await expect(deploy(options)).rejects.toThrow('Authentication timed out');
    await expect(access(join(project, '.modelence/tmp/source.zip'))).rejects.toThrow();
  });

  it('stops before uploading when Studio does not report the environment', async () => {
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (host, path, args) =>
      path === '/api/upload-bundle'
        ? { uploadUrl: 'https://upload.example/source', bundleName: 'source.zip' }
        : original(host, path, args)
    );
    await expect(deploy(options)).rejects.toThrow('Modelence Cloud is too old for this CLI');
    expect(upload).not.toHaveBeenCalled();
    expect(request.mock.calls.some(([, path]) => path === '/api/deploy')).toBe(false);
  });

  it('reports a failed rollout through the exit code', async () => {
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (host, path, args) =>
      path === '/api/deploy/status'
        ? { ...completed, status: 'deploy-failed', errors: ['Health check failed'] }
        : original(host, path, args)
    );
    await deploy(options);
    expect(process.exitCode).toBe(1);
  });

  // The app's own crash ("DATABASE_URL must be set") says nothing about where to set it.
  it('names declared variables without a value and where to set them', async () => {
    const configUrl = 'https://studio.example/environments/env-id/config';
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (host, path, args) => {
      if (path === '/api/deploy') {
        return {
          ...((await original(host, path, args)) as object),
          missingEnvVars: ['DATABASE_URL'],
          configUrl,
        };
      }
      if (path === '/api/deploy/status') {
        return {
          ...completed,
          status: 'deploy-failed',
          errors: [],
          missingEnvVars: ['DATABASE_URL', 'CLERK_SECRET_KEY'],
          configUrl,
        };
      }
      return original(host, path, args);
    });
    await deploy(options);
    expect(console.warn).toHaveBeenCalledWith(
      `Warning: DATABASE_URL is declared in modelence.config.json but has no value in this environment. Set it at ${configUrl}`
    );
    expect(vi.mocked(console.error).mock.calls.at(-1)?.[0]).toBe(
      `DATABASE_URL, CLERK_SECRET_KEY are declared in modelence.config.json but have no value in this environment. Set them at ${configUrl}, then deploy again.`
    );
    expect(process.exitCode).toBe(1);
  });

  // A failing build is not fixed by setting variables; its errors stay last on screen.
  it('names missing variables before other errors, without suggesting a redeploy', async () => {
    const configUrl = 'https://studio.example/environments/env-id/config';
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (host, path, args) =>
      path === '/api/deploy/status'
        ? {
            ...completed,
            status: 'build-failed',
            errors: ['npm ci failed'],
            missingEnvVars: ['DATABASE_URL'],
            configUrl,
          }
        : original(host, path, args)
    );
    await deploy(options);
    const errors = vi.mocked(console.error).mock.calls.map(([line]) => line);
    expect(errors).toEqual([
      `DATABASE_URL is declared in modelence.config.json but has no value in this environment. Set it at ${configUrl}`,
      '  npm ci failed',
    ]);
  });
});

// The app recorded for a project, optionally with the environment earlier
// CLIs saved next to it.
async function saveProject(
  appId: string,
  host: string | null = options.host,
  legacyEnvAlias?: string
) {
  await mkdir(join(project, '.modelence'), { recursive: true });
  const entry = {
    appId,
    ...(legacyEnvAlias
      ? {
          deploy: {
            environmentId: `${legacyEnvAlias}-id`,
            appAlias: 'app',
            envAlias: legacyEnvAlias,
          },
        }
      : {}),
  };
  await writeFile(
    join(project, '.modelence/project.json'),
    JSON.stringify(host ? { hosts: { [host]: entry } } : entry)
  );
}

async function readSavedProject() {
  try {
    return JSON.parse(await readFile(join(project, '.modelence/project.json'), 'utf8'));
  } catch {
    return null;
  }
}

describe('in CI', () => {
  beforeEach(() => {
    vi.mocked(isCI).mockReturnValue(true);
  });

  it('fails at once without --env, before building or uploading', async () => {
    await expect(deploy({ host: options.host, app: 'app' })).rejects.toThrow(
      'Pass --env <environment>'
    );
    expect(authenticateCli).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    await expect(access(join(project, '.modelence/tmp/source.zip'))).rejects.toThrow();
  });

  it('fails at once without an app', async () => {
    await expect(deploy({ host: options.host, env: 'prod' })).rejects.toThrow(
      'CI deploys never open the browser to pick the app. Pass --app'
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('fails at once without a token', async () => {
    vi.stubEnv('MODELENCE_TOKEN', '');
    await expect(deploy(options)).rejects.toThrow(
      'CI deploys never open the browser to sign in. Set MODELENCE_TOKEN.'
    );
    expect(authenticateCli).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('fails instead of signing in again when the token is rejected', async () => {
    request.mockRejectedValueOnce(new StudioApiError('Expired', 401));
    const failure = deploy(options);
    await expect(failure).rejects.toThrow(
      'Expired CI deploys never sign in again in the browser. ' +
        'Set a MODELENCE_TOKEN that covers this environment. Nothing was deployed.'
    );
    // Rejected before the build: no deploy exists to keep running.
    await expect(failure).rejects.not.toThrow(/already started/);
    expect(authenticateCli).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it('says the deploy keeps running when the token is rejected while following it', async () => {
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (host, path, args) => {
      if (path === '/api/deploy/status') throw new StudioApiError('Expired', 401);
      return original(host, path, args);
    });
    await expect(deploy(options)).rejects.toThrow(
      'CI deploys never sign in again in the browser. ' +
        'Set a MODELENCE_TOKEN that covers this environment. ' +
        'The deploy already started (build build-id) and keeps running; check the dashboard.'
    );
    expect(request.mock.calls.filter(([, path]) => path === '/api/deploy')).toHaveLength(1);
  });

  it('deploys to explicit flags without the browser', async () => {
    await saveProject('saved-app-id');
    await deploy(options);
    expect(authenticateCli).not.toHaveBeenCalled();
    const [, , args] = request.mock.calls.find(([, path]) => path === '/api/upload-bundle')!;
    expect(args?.body).toMatchObject({ appAlias: 'app', envAlias: 'prod' });
  });

  // The same code goes to staging and production: only --env says which.
  it('deploys the saved app to the environment named with --env', async () => {
    await saveProject('app-id');
    await deploy({ host: options.host, env: 'staging' });
    await deploy({ host: options.host, env: 'prod' });
    const bodies = request.mock.calls
      .filter(([, path]) => path === '/api/upload-bundle')
      .map(([, , args]) => args?.body);
    // Each deploy asks twice: before the build and before the upload.
    expect(bodies).toEqual([
      { appId: 'app-id', envAlias: 'staging', kind: 'source' },
      { appId: 'app-id', envAlias: 'staging', kind: 'source' },
      { appId: 'app-id', envAlias: 'prod', kind: 'source' },
      { appId: 'app-id', envAlias: 'prod', kind: 'source' },
    ]);
  });

  it('never deploys to an environment saved by an earlier CLI', async () => {
    await saveProject('app-id', options.host, 'staging');
    await expect(deploy({ host: options.host })).rejects.toThrow('Pass --env');
    expect(request).not.toHaveBeenCalled();
  });
});

describe('variables check', () => {
  it('has Studio refuse the deploy while required variables have no value', async () => {
    await deploy(options);
    const [, , args] = request.mock.calls.find(([, path]) => path === '/api/deploy')!;
    expect(args?.body).toMatchObject({ checkEnv: true });
  });

  it('skips that check with --skip-env-check', async () => {
    await deploy({ ...options, skipEnvCheck: true });
    const [, , args] = request.mock.calls.find(([, path]) => path === '/api/deploy')!;
    expect(args?.body).not.toHaveProperty('checkEnv');
  });

  it('asks Studio to rebuild every service with --rebuild-all, and only then', async () => {
    await deploy(options);
    const [, , plain] = request.mock.calls.find(([, path]) => path === '/api/deploy')!;
    expect(plain?.body).not.toHaveProperty('rebuildAll');

    request.mockClear();
    await deploy({ ...options, rebuildAll: true });
    const [, , rebuilding] = request.mock.calls.find(([, path]) => path === '/api/deploy')!;
    expect(rebuilding?.body).toMatchObject({ rebuildAll: true });
  });
});

describe('--size', () => {
  it('sends the sizes of the databases the deploy adds, and only when given', async () => {
    await deploy(options);
    const [, , plain] = request.mock.calls.find(([, path]) => path === '/api/deploy')!;
    expect(plain?.body).not.toHaveProperty('sizes');

    request.mockClear();
    await deploy({ ...options, size: ['main-db=postgres-free', 'cache=redis-250mb'] });
    const [, , sized] = request.mock.calls.find(([, path]) => path === '/api/deploy')!;
    expect(sized?.body).toMatchObject({
      sizes: { 'main-db': 'postgres-free', cache: 'redis-250mb' },
    });
  });

  it.each([
    ['main-db', 'use --size <name>=<size>'],
    ['=postgres-free', 'use --size <name>=<size>'],
    ['main-db=', 'use --size <name>=<size>'],
  ])('refuses %j before anything is uploaded', async (value, message) => {
    await expect(deploy({ ...options, size: [value] })).rejects.toThrow(message);
    expect(upload).not.toHaveBeenCalled();
  });

  it('refuses two sizes for one name', () => {
    expect(() => parseSizes(['db=postgres-free', 'db=postgres-1gb'])).toThrow(
      '"db" already has a size'
    );
  });
});

describe('deploy target and login', () => {
  beforeEach(() => {
    vi.stubEnv('MODELENCE_TOKEN', '');
  });

  function saveLogin(token: string, environments: [string, Access][] = [['prod', 'write']]) {
    return writeLogin(options.host, {
      token,
      appId: 'app-id',
      appAlias: 'app',
      environments: environments.map(([alias, access]) => ({ alias, access })),
    });
  }

  const uploads = () => request.mock.calls.filter(([, path]) => path === '/api/upload-bundle');

  // Not even the only one: an agent setting up staging must not overwrite production.
  it("lists the app's environments without --env, and deploys nowhere", async () => {
    await saveProject('app-id');
    await saveLogin('saved-token', [['production', 'write']]);
    const stopped = deploy({ host: options.host });
    // A stop, not a failure: exit code 2, without "Deploy failed".
    await expect(stopped).rejects.toBeInstanceOf(ActionRequiredError);
    await expect(stopped).rejects.toThrow(
      'The login for this app covers production. Pass --env with the environment to deploy to. ' +
        "Another of the app's environments, or a new name to create one, signs in again to allow it. " +
        'Deploys never pick the environment for you.'
    );
    expect(authenticateCli).not.toHaveBeenCalled();
    expect(build).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('signs in to learn the environments when the app has no login yet', async () => {
    await saveProject('app-id');
    const stopped = deploy({ host: options.host });
    await expect(stopped).rejects.toBeInstanceOf(ActionRequiredError);
    await expect(stopped).rejects.toThrow(
      'The login for this app covers prod, staging. Pass --env'
    );
    expect(vi.mocked(authenticateCli).mock.calls[0][1]?.hint).toEqual({});
    expect(request).not.toHaveBeenCalled();
  });

  // So `npx modelence@latest deploy` in the docs still works for a first deploy.
  it('deploys a new project to production without --env', async () => {
    vi.mocked(authenticateCli).mockResolvedValue(
      signedIn('browser-token', [['production', 'write']])
    );
    await deploy({ host: options.host });
    expect(authenticateCli).toHaveBeenCalledWith(
      options.host,
      expect.objectContaining({ hint: { envAlias: 'production' } })
    );
    expect(uploads()[0][2]?.body).toMatchObject({ appId: 'app-id', envAlias: 'production' });
    expect(console.log).toHaveBeenCalledWith(
      'No --env given: this new project deploys to production.'
    );
  });

  it('signs in before building when the saved login only reads the environment', async () => {
    await saveProject('app-id');
    await saveLogin('read-only', [['prod', 'read']]);
    vi.mocked(canWaitForSignIn).mockReturnValue(false);
    await expect(deploy({ host: options.host, env: 'prod' })).rejects.toBeInstanceOf(
      SignInRequiredError
    );
    expect(process.stderr.write).toHaveBeenCalledWith(
      'The login for this app can only read prod. Signing in again.\n'
    );
    expect(build).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    await expect(access(join(project, '.modelence/tmp/source.zip'))).rejects.toThrow();
  });

  it('signs in for an environment the saved login does not cover, then deploys', async () => {
    await saveProject('app-id');
    await saveLogin('prod-only');
    await deploy({ host: options.host, env: 'staging' });
    expect(authenticateCli).toHaveBeenCalledWith(
      options.host,
      expect.objectContaining({ appId: 'app-id', hint: { envAlias: 'staging' } })
    );
    expect(uploads().map(([, , args]) => args?.token)).toEqual(['browser-token', 'browser-token']);
  });

  it('stops before building when the new sign-in still leaves the environment out', async () => {
    await saveProject('app-id');
    const stopped = deploy({ host: options.host, env: 'preview' });
    await expect(stopped).rejects.toBeInstanceOf(ActionRequiredError);
    await expect(stopped).rejects.toThrow(
      'The login for this app does not cover preview. Run the command again, and on the sign-in page allow changes to preview, or create it there.'
    );
    expect(request).not.toHaveBeenCalled();
  });

  // The last run found the saved login refused and left a sign-in waiting.
  it('collects a sign-in left pending once Studio refuses the login again, before building', async () => {
    await saveProject('app-id');
    await saveLogin('stale');
    vi.mocked(canWaitForSignIn).mockReturnValue(false);
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (host, path, args) => {
      if (args?.token === 'stale') throw new StudioApiError('Invalid token', 401);
      return original(host, path, args);
    });
    // Expired or revoked: Studio says so before anything is built.
    await expect(deploy({ host: options.host, env: 'prod' })).rejects.toBeInstanceOf(
      SignInRequiredError
    );
    expect(uploads()).toHaveLength(1);
    expect(console.log).not.toHaveBeenCalledWith(expect.stringMatching(/^Packed /));

    vi.mocked(pollForToken).mockResolvedValue(signedIn('fresh'));
    await deploy({ host: options.host, env: 'prod' });
    expect(uploads().map(([, , args]) => args?.token)).toEqual([
      'stale',
      'stale',
      'fresh',
      'fresh',
    ]);
    expect(startSignIn).toHaveBeenCalledTimes(1);
  });

  it('stops for the person when signing in again still allows no changes', async () => {
    await saveProject('app-id');
    await saveLogin('stale');
    vi.mocked(authenticateCli).mockResolvedValue(signedIn('read-only', [['prod', 'read']]));
    request.mockRejectedValueOnce(new StudioApiError('Invalid token', 401));
    const stopped = deploy({ host: options.host, env: 'prod' });
    await expect(stopped).rejects.toBeInstanceOf(ActionRequiredError);
    await expect(stopped).rejects.toThrow(
      'The login for this app can only read prod. Run the command again, and on the sign-in page allow changes to prod.'
    );
    expect(uploads()).toHaveLength(1);
  });

  it("deploys with the app's saved login, without the browser", async () => {
    await saveProject('app-id');
    await saveLogin('saved-token');
    await deploy({ host: options.host, env: 'prod' });
    expect(authenticateCli).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith(
      options.host,
      '/api/upload-bundle',
      expect.objectContaining({
        token: 'saved-token',
        body: { appId: 'app-id', envAlias: 'prod', kind: 'source' },
      })
    );
  });

  it('finds the saved login by the alias passed with --app', async () => {
    await saveLogin('saved-token');
    await deploy({ host: options.host, app: 'app', env: 'prod' });
    expect(authenticateCli).not.toHaveBeenCalled();
    const [, , args] = request.mock.calls.find(([, path]) => path === '/api/upload-bundle')!;
    expect(args).toMatchObject({ token: 'saved-token', body: { appAlias: 'app' } });
  });

  it('signs in for the saved app and the named environment when there is no login', async () => {
    await saveProject('app-id');
    await deploy({ host: options.host, env: 'staging' });
    expect(authenticateCli).toHaveBeenCalledWith(
      options.host,
      expect.objectContaining({ purpose: 'cli', appId: 'app-id', hint: { envAlias: 'staging' } })
    );
    const [, , args] = request.mock.calls.find(([, path]) => path === '/api/upload-bundle')!;
    expect(args).toMatchObject({
      token: 'browser-token',
      body: { appId: 'app-id', envAlias: 'staging' },
    });
  });

  // An agent's shell shows the link only once the command exits.
  it('stops at the sign-in link in an agent shell, before building anything', async () => {
    vi.mocked(canWaitForSignIn).mockReturnValue(false);
    await saveProject('app-id');
    await expect(deploy({ host: options.host, env: 'prod' })).rejects.toBeInstanceOf(
      SignInRequiredError
    );
    expect(authenticateCli).not.toHaveBeenCalled();
    expect(build).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    await expect(access(join(project, '.modelence/tmp/source.zip'))).rejects.toThrow();
  });

  it('says not to deploy again when the login stops working while the build runs', async () => {
    await saveProject('app-id');
    await saveLogin('saved-token');
    vi.mocked(canWaitForSignIn).mockReturnValue(false);
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (host, path, args) => {
      if (path === '/api/deploy/status') throw new StudioApiError('Invalid token', 401);
      return original(host, path, args);
    });
    const failure = deploy({ host: options.host, env: 'prod' });
    // Not "Deploy failed": the deploy goes on.
    await expect(failure).rejects.toBeInstanceOf(ActionRequiredError);
    await expect(failure).rejects.toThrow(
      'The deploy already started (build build-id) and keeps running; do not deploy again.'
    );
    await expect(failure).rejects.toThrow(
      'npx modelence@latest builds logs build-id --env prod --host https://studio.example'
    );
    expect(request.mock.calls.filter(([, path]) => path === '/api/deploy')).toHaveLength(1);
  });

  it('records only the app picked on the sign-in page', async () => {
    await deploy({ host: options.host, env: 'prod' });
    expect(vi.mocked(authenticateCli).mock.calls[0][1]).toMatchObject({ appId: undefined });
    expect(await readSavedProject()).toEqual({
      hosts: { [options.host]: { appId: 'app-id' } },
    });
    const [, , args] = request.mock.calls.find(([, path]) => path === '/api/upload-bundle')!;
    expect(args?.body).toMatchObject({ appId: 'app-id', envAlias: 'prod' });
  });

  it('records a Modelence Cloud app at the top level, where released CLIs read it', async () => {
    await deploy({ host: 'https://cloud.modelence.com', env: 'prod' });
    expect(await readSavedProject()).toEqual({ appId: 'app-id' });
  });

  it('drops the environment an earlier CLI saved', async () => {
    await saveProject('app-id', null, 'prod');
    await deploy({ host: 'https://cloud.modelence.com', env: 'prod' });
    expect(await readSavedProject()).toEqual({ appId: 'app-id' });
  });

  it('keeps apps for different Studios side by side', async () => {
    await saveProject('cloud-app-id', null);
    await deploy({ host: options.host, env: 'prod' });
    expect(await readSavedProject()).toEqual({
      appId: 'cloud-app-id',
      hosts: { [options.host]: { appId: 'app-id' } },
    });
  });

  it('says which Studio the saved app is for when it does not apply', async () => {
    await saveProject('app-id', 'https://other.example');
    vi.mocked(isCI).mockReturnValue(true);
    vi.stubEnv('MODELENCE_TOKEN', 'ci-token');
    await expect(deploy({ host: options.host, env: 'prod' })).rejects.toThrow(
      'is for https://other.example, not this Studio. Pass --host to deploy there.'
    );
  });

  // App ids only mean something on the Studio they were picked on.
  it('ignores an app saved for another host and has one picked on the sign-in page', async () => {
    await saveProject('other-app-id', 'https://other.example');
    await deploy({ host: options.host, env: 'prod' });
    expect(authenticateCli).toHaveBeenCalledWith(
      options.host,
      expect.objectContaining({ purpose: 'cli', appId: undefined })
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('is for https://other.example, not this Studio')
    );
    // The other Studio's app is kept.
    const saved = await readSavedProject();
    expect(saved.hosts['https://other.example'].appId).toBe('other-app-id');
    expect(saved.hosts[options.host].appId).toBe('app-id');
  });

  it('takes an app saved without a host as one for Modelence Cloud', async () => {
    await saveProject('cloud-app-id', null);
    vi.mocked(isCI).mockReturnValue(true);
    vi.stubEnv('MODELENCE_TOKEN', 'ci-token');
    await deploy({ host: 'https://cloud.modelence.com', env: 'prod' });
    expect(authenticateCli).not.toHaveBeenCalled();
    const [, , args] = request.mock.calls.find(([, path]) => path === '/api/upload-bundle')!;
    expect(args?.body).toMatchObject({ appId: 'cloud-app-id', envAlias: 'prod' });
  });
});

describe('after the deploy starts', () => {
  const printed = () =>
    vi
      .mocked(console.log)
      .mock.calls.map(([line]) => String(line))
      .join('\n');
  const written = (stream: NodeJS.WriteStream) =>
    vi
      .mocked(stream.write)
      .mock.calls.map(([text]) => String(text))
      .join('');
  const stdout = () => written(process.stdout);
  const notes = () => written(process.stderr);
  const polled = () => request.mock.calls.some(([, path]) => path === '/api/deploy/status');

  // An agent reads the output only once the command ends.
  it('returns at once in an agent shell, with the commands that check on the deploy', async () => {
    vi.mocked(isAgentShell).mockReturnValue(true);
    await deploy({ ...options, confirm: true });
    expect(polled()).toBe(false);
    expect(printed()).toContain('Deployment started: https://studio.example/build');
    expect(printed()).toContain(
      'npx modelence@latest builds logs build-id --env prod --app app --host https://studio.example'
    );
    expect(printed()).toContain('npx modelence@latest status --env prod --app app');
    expect(process.exitCode).toBeFalsy();
    await expect(access(join(project, '.modelence/tmp/source.zip'))).rejects.toThrow();
  });

  it('names only the flags the deploy was given', async () => {
    vi.mocked(isAgentShell).mockReturnValue(true);
    await deploy({ env: 'prod', app: 'app', confirm: true });
    expect(printed()).toContain('builds logs build-id --env prod --app app --lines 30');
    expect(printed()).not.toContain('--host');
  });

  it('follows the build in an agent shell with --wait', async () => {
    vi.mocked(isAgentShell).mockReturnValue(true);
    await deploy({ ...options, wait: true, confirm: true });
    expect(polled()).toBe(true);
  });

  // An agent that doesn't wait still gets the link, or the deploy just expires.
  it('prints the approval link of a deploy that adds paid databases, also without waiting', async () => {
    vi.mocked(isAgentShell).mockReturnValue(true);
    const deployRoute = request.getMockImplementation();
    request.mockImplementation(async (host, path, args) => {
      const result = (await deployRoute?.(host, path, args)) as Record<string, unknown>;
      return path === '/api/deploy' ? { ...result, approvalUrl: 'https://approve' } : result;
    });
    await deploy({ ...options, confirm: true });
    expect(polled()).toBe(false);
    expect(notes()).toContain(
      'This deploy adds paid databases. It starts once someone approves them at https://approve ' +
        '(within 30 minutes).'
    );
    expect(printed()).toContain('The deploy starts once it is approved');
  });

  describe('when Studio says what to approve', () => {
    const approval = {
      message:
        'DELETE  uploads (S3 bucket)\n        All files in it will be deleted.\n' +
        'Tell the user, and ask them to approve here: https://approve',
      changes: [
        { action: 'delete', type: 's3', name: 'uploads' },
        { action: 'create', type: 's3', name: 'media' },
      ],
    };

    beforeEach(() => {
      const deployRoute = request.getMockImplementation();
      request.mockImplementation(async (host, path, args) => {
        const result = (await deployRoute?.(host, path, args)) as Record<string, unknown>;
        return path === '/api/deploy'
          ? { ...result, approvalUrl: 'https://approve', approval }
          : result;
      });
    });

    it('prints its message as it is', async () => {
      await deploy({ ...options, wait: false });
      expect(notes()).toContain(`${approval.message}\n`);
      expect(notes()).not.toContain('paid databases');
    });

    it('passes the changes on with --json, the only thing on stdout', async () => {
      // console.log writes to stdout, as outside the tests.
      vi.mocked(console.log).mockImplementation((line) => void process.stdout.write(`${line}\n`));
      await deploy({ ...options, wait: false, json: true });
      expect(JSON.parse(stdout())).toEqual({
        app: 'app',
        env: 'prod',
        environmentId: 'env-id',
        buildId: 'build-id',
        deploymentUrl: 'https://studio.example/build',
        approval: { url: 'https://approve', ...approval },
        status: 'approval-pending',
        siteUrl: null,
        errors: [],
      });
      expect(notes()).toContain('Uploaded, waiting for approval: https://studio.example/build');
      expect(notes()).toContain(approval.message);
    });
  });

  it('reports how the deploy went with --json once it is live', async () => {
    await deploy({ ...options, json: true });
    expect(JSON.parse(stdout())).toMatchObject({
      approval: null,
      status: 'deploy-completed',
      siteUrl: 'https://site.example',
    });
  });

  it('reports a failed deploy with --json, and still exits with 1', async () => {
    const route = request.getMockImplementation();
    request.mockImplementation(async (host, path, args) =>
      path === '/api/deploy/status'
        ? { ...completed, status: 'build-failed', siteUrl: null, errors: ['npm ci failed'] }
        : route?.(host, path, args)
    );
    await deploy({ ...options, json: true });
    expect(JSON.parse(stdout())).toMatchObject({
      status: 'build-failed',
      errors: ['npm ci failed'],
    });
    expect(process.exitCode).toBe(1);
  });

  // The caller reads stdout; the exit code still comes from the thrown error.
  it('prints a stop for the user as JSON with --json', async () => {
    vi.mocked(isAgentShell).mockReturnValue(true);
    const stopped = deploy({ ...options, json: true });
    await expect(stopped).rejects.toBeInstanceOf(ActionRequiredError);
    expect(JSON.parse(stdout())).toEqual({
      error: expect.stringContaining('run the same command again with --confirm'),
      actionRequired: true,
    });
  });

  it('prints a deploy Studio refuses as JSON with --json', async () => {
    const route = request.getMockImplementation();
    request.mockImplementation(async (host, path, args) => {
      if (path === '/api/deploy') throw new StudioApiError('API_KEY has no value', 400);
      return route?.(host, path, args);
    });
    await expect(deploy({ ...options, json: true })).rejects.toThrow('API_KEY has no value');
    expect(JSON.parse(stdout())).toEqual({ error: 'API_KEY has no value', actionRequired: false });
  });

  it('returns at once with --no-wait, also with a person at the terminal', async () => {
    await deploy({ ...options, wait: false });
    expect(polled()).toBe(false);
  });

  it('follows the build by default outside an agent shell', async () => {
    await deploy(options);
    expect(polled()).toBe(true);
  });
});

describe('deploys in an agent shell', () => {
  beforeEach(() => {
    vi.mocked(isAgentShell).mockReturnValue(true);
    vi.mocked(canWaitForSignIn).mockReturnValue(false);
    vi.stubEnv('MODELENCE_TOKEN', '');
  });

  const deploys = () => request.mock.calls.filter(([, path]) => path === '/api/deploy');

  it('stop for the user to confirm, before signing in or building', async () => {
    const stopped = deploy(options);
    await expect(stopped).rejects.toBeInstanceOf(DeployConfirmationError);
    await expect(stopped).rejects.toThrow(
      'This deploys to prod of app. Nothing was built or uploaded.'
    );
    await expect(stopped).rejects.toThrow(
      'npx modelence@latest builds list --env prod --app app --host https://studio.example shows its commit'
    );
    await expect(stopped).rejects.toThrow(
      'Once they confirm, run the same command again with --confirm.'
    );
    expect(startSignIn).not.toHaveBeenCalled();
    expect(build).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  // A name tells nothing: production may be called live or main.
  it.each(['staging', 'live', 'production'])('stop for %s too', async (env) => {
    await expect(deploy({ ...options, env })).rejects.toThrow(
      `This deploys to ${env} of app. Nothing was built or uploaded.`
    );
    expect(startSignIn).not.toHaveBeenCalled();
  });

  it('also for the production environment a new project defaults to', async () => {
    await expect(deploy({ host: options.host })).rejects.toThrow(
      'This deploys to production of a new app.'
    );
    expect(startSignIn).not.toHaveBeenCalled();
  });

  it('go ahead once confirmed with --confirm', async () => {
    vi.stubEnv('MODELENCE_TOKEN', 'token');
    await deploy({ ...options, confirm: true });
    expect(deploys()).toHaveLength(1);
  });

  // Agents add -y by habit; released CLIs accepted it without asking anything.
  it('are not confirmed by --yes, and say so', async () => {
    vi.stubEnv('MODELENCE_TOKEN', 'token');
    const stopped = deploy({ ...options, yes: true });
    await expect(stopped).rejects.toBeInstanceOf(DeployConfirmationError);
    await expect(stopped).rejects.toThrow('--yes does not confirm a deploy; only --confirm does.');
    expect(deploys()).toHaveLength(0);
  });

  // A person at the terminal typed the target; CI deploys what its pipeline approved.
  it('never stop outside an agent shell', async () => {
    vi.mocked(isAgentShell).mockReturnValue(false);
    vi.stubEnv('MODELENCE_TOKEN', 'token');
    await deploy({ ...options, env: 'production' });
    expect(deploys()).toHaveLength(1);
  });
});

describe('status polling', () => {
  it('waits for provisioning before allowing an upload', async () => {
    vi.useFakeTimers();
    request
      .mockResolvedValueOnce({ status: 'provisioning' })
      .mockResolvedValueOnce({ status: 'ready' });
    const waiting = waitForEnvironmentReady(options.host, 'token', 'env-id');
    await vi.advanceTimersByTimeAsync(3000);
    await waiting;
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('preserves the log cursor when a poll temporarily returns no logs', async () => {
    vi.useFakeTimers();
    request
      .mockResolvedValueOnce({
        ...completed,
        status: 'building',
        logs: ['a', 'b'],
        logCursor: 'f/2',
      })
      .mockResolvedValueOnce({ ...completed, status: 'building', logCursor: null })
      .mockResolvedValueOnce(completed);
    const following = followDeploy(
      { host: options.host, token: 'token' },
      vi.fn(),
      'env-id',
      'build-id'
    );
    await vi.advanceTimersByTimeAsync(6000);
    await following;
    expect(request.mock.calls.map(([, , args]) => args?.query?.logCursor)).toEqual([
      undefined,
      'f/2',
      'f/2',
    ]);
  });

  it('keeps watching from the same log position when Studio cannot be reached', async () => {
    vi.useFakeTimers();
    const noted = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    request
      .mockResolvedValueOnce({ ...completed, status: 'building', logCursor: 'f/2' })
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(new StudioApiError('Bad gateway', 502))
      .mockResolvedValueOnce({ ...completed, status: 'building', logCursor: 'f/4' })
      .mockRejectedValueOnce(new StudioApiError('Bad gateway', 502))
      .mockResolvedValueOnce(completed);
    const following = followDeploy(
      { host: options.host, token: 'token' },
      vi.fn(),
      'env-id',
      'build-id'
    );
    await Promise.all([following, vi.advanceTimersByTimeAsync(15000)]);
    expect(request.mock.calls.map(([, , args]) => args?.query?.logCursor)).toEqual([
      undefined,
      'f/2',
      'f/2',
      'f/2',
      'f/4',
      'f/4',
    ]);
    // Once per outage, not on every poll.
    expect(noted.mock.calls.map(([text]) => text)).toEqual([
      'Could not read the deploy status, retrying: TypeError: fetch failed\n',
      'Could not read the deploy status, retrying: StudioApiError: Bad gateway\n',
    ]);
    expect(process.exitCode).not.toBe(1);
  });

  it('gives up at the deadline when Studio stays unreachable', async () => {
    vi.useFakeTimers();
    request.mockRejectedValue(new TypeError('fetch failed'));
    const following = followDeploy(
      { host: options.host, token: 'token' },
      vi.fn(),
      'env-id',
      'build-id'
    );
    await Promise.all([following, vi.advanceTimersByTimeAsync(30 * 60 * 1000)]);
    expect(console.error).toHaveBeenCalledWith(
      'Timed out waiting for the deployment; check the dashboard for its status.'
    );
    expect(process.exitCode).toBe(1);
  });

  it('waits for approval, and keeps a full build deadline after it', async () => {
    vi.useFakeTimers();
    const pending = { ...completed, status: 'approval-pending', approvalUrl: 'https://approve' };
    request.mockImplementation(async () => pending);
    const following = followDeploy(
      { host: options.host, token: 'token' },
      vi.fn(),
      'env-id',
      'build-id'
    );
    // Longer than the 30-minute build watch: waiting for approval doesn't count.
    await vi.advanceTimersByTimeAsync(40 * 60 * 1000);
    request.mockImplementation(async () => completed);
    await vi.advanceTimersByTimeAsync(3000);
    await following;
    expect(vi.mocked(console.error).mock.calls.map(([line]) => line)).toEqual([
      'Waiting for approval...',
    ]);
    expect(vi.mocked(console.log).mock.calls.map(([line]) => line)).toContain(
      'Live at https://site.example'
    );
    expect(process.exitCode).toBe(0);
  });

  it('fails with the reason when the deploy never started', async () => {
    request.mockResolvedValueOnce({
      ...completed,
      status: 'upload-failed',
      errors: ['Nobody approved the databases in time.'],
    });
    await followDeploy({ host: options.host, token: 'token' }, vi.fn(), 'env-id', 'build-id');
    expect(vi.mocked(console.error).mock.calls.map(([line]) => line)).toEqual([
      'The deploy did not start.',
      '  Nobody approved the databases in time.',
    ]);
    expect(process.exitCode).toBe(1);
  });
});
