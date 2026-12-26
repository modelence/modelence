import type { AppRef, LoginAccess } from './authCache';
import {
  assertEnvTokenHost,
  isUnauthorized,
  loginCovers,
  resolveHost,
  resolveLogin,
} from './deploySession';
import { describeOtherHosts, resolveTargetFromOptions, type NamedTarget } from './deployTarget';
import { otherAppHosts, projectForHost, readProject, type HostProject } from './project';
import { requireAccess, signIn, signInAgain } from './signIn';
import { StudioApiError, studioRequest } from './studioApi';
import { isCI } from './terminal';

/*
  What the commands that work on a deployed environment share (`status`,
  `logs`, `builds`, `env`, `buckets`, `restart`): which environment, and a login to use
  it with. The environment is always named with --env, never picked for the
  user; the app can come from .modelence/project.json. The login is the
  app's, shared with `modelence deploy`, asked for in the browser when there
  is none, when it wasn't approved for what the command does there (`access`:
  read, or write for a change), or when Studio rejects it. Unlike a deploy,
  these never record the app in .modelence/project.json: `logs --app other`
  must not make the next deploy from this folder go to that app.
*/

export interface EnvironmentOptions {
  app?: string;
  env?: string;
  host?: string;
}

export interface EnvironmentSession {
  host: string;
  get<T>(path: string, query?: Record<string, string | number>): Promise<T>;
  post<T>(path: string, body?: object): Promise<T>;
}

// The app as the command names it: --app, else the one in .modelence/project.json.
export function appRefFor(options: { app?: string }, project: HostProject): AppRef {
  return options.app ? { appAlias: options.app } : { appId: project.appId };
}

export function resolveEnvironmentTarget(
  options: EnvironmentOptions,
  project: HostProject,
  otherHosts: string[]
): NamedTarget {
  if (options.env && (options.app || project.appId)) {
    const target = resolveTargetFromOptions(options, project, otherHosts);
    if (target) {
      return target;
    }
  }
  const needed = [
    options.env ? null : '--env <environment>',
    options.app || project.appId ? null : '--app <app>',
  ].filter(Boolean);
  const hostNote =
    !options.app && otherHosts.length > 0 ? ` Note: ${describeOtherHosts(otherHosts)}` : '';
  throw new Error(`Pass ${needed.join(' and ')} to say where.${hostNote}`);
}

export async function openEnvironment(
  options: EnvironmentOptions,
  access: LoginAccess = 'read'
): Promise<EnvironmentSession> {
  const cwd = process.cwd();
  const host = await resolveHost(options.host, cwd);
  assertEnvTokenHost(options.host, host);
  const savedProject = await readProject(cwd);
  const project = projectForHost(savedProject, host);
  const otherHosts = project.appId ? [] : otherAppHosts(savedProject, host);
  const target = resolveEnvironmentTarget(options, project, otherHosts);

  const app = appRefFor(options, project);
  const envAlias = target.envAlias;
  // A token from the environment can't be replaced by signing in again.
  const canSignIn = !isCI() && !process.env.MODELENCE_TOKEN;
  const saved = await resolveLogin(host, app);
  const covered = saved && loginCovers(saved, envAlias, access);
  /*
    A saved login that allows this is used even with a sign-in left waiting
    (one started by a command that needed more). If Studio refuses it, the
    request below signs in again, which collects that sign-in.
  */
  let token = covered ? saved.token : null;
  if (!token) {
    if (!canSignIn) {
      throw new Error('CI runs never open the browser to sign in. Set MODELENCE_TOKEN.');
    }
    token = requireAccess(await signIn(host, { app, envAlias }), envAlias, access).token;
  }

  const request = async <T>(
    path: string,
    options: { method?: 'GET' | 'POST'; query?: Record<string, string | number>; body?: object }
  ): Promise<T> => {
    const send = () =>
      studioRequest<T>(host, path, { ...options, token: token ?? undefined }).catch(explain);
    try {
      return await send();
    } catch (error) {
      if (!isUnauthorized(error)) {
        throw error;
      }
      const login = await signInAgain(host, {
        app,
        envAlias,
        canSignIn,
        reason: error instanceof Error ? error.message : undefined,
        refusal: 'Set a MODELENCE_TOKEN that covers this environment.',
      });
      token = requireAccess(login, envAlias, access).token;
      return await send();
    }
  };

  return {
    host,
    get: (path, query = {}) => request(path, { query: { ...target, ...query } }),
    post: (path, body = {}) => request(path, { method: 'POST', body: { ...target, ...body } }),
  };
}

// A Studio without these routes answers with its web page, or a bare 404.
function explain(error: unknown): never {
  const isMissingRoute = error instanceof StudioApiError && error.status === 404 && !error.isJson;
  if (isMissingRoute || error instanceof SyntaxError) {
    throw new Error('This Modelence Studio does not support this command yet.');
  }
  throw error;
}
