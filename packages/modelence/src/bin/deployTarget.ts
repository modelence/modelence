import type { DeployOptions } from './deploy';
import type { HostProject } from './project';

export type CliTarget =
  | { environmentId: string }
  | { appAlias: string; envAlias: string }
  | { appId: string; envAlias: string };

// A target as the command line names it: always with the environment's alias.
export type NamedTarget = Exclude<CliTarget, { environmentId: string }>;

/*
  The target named on the command line, if any. The environment is never
  taken from .modelence/project.json: the same code goes to several
  environments, so it is named with --env or picked in the browser on every
  deploy. Only the app can come from the file.
*/
export function resolveTargetFromOptions(
  options: DeployOptions,
  project: HostProject,
  // Studios the project has an app for, when it has none for this one.
  otherHosts: string[] = []
): NamedTarget | null {
  if (options.app && options.env) {
    return { appAlias: options.app, envAlias: options.env };
  }
  if (options.env && project.appId) {
    return { appId: project.appId, envAlias: options.env };
  }
  if (options.env && !options.app && otherHosts.length > 0) {
    throw new Error(
      `--env needs --app here: ${describeOtherHosts(otherHosts)} Pass --app too, or --host to deploy there.`
    );
  }
  if (options.app || options.env) {
    throw new Error('Pass both --app and --env, or neither to pick the target in the browser.');
  }
  return null;
}

export function describeOtherHosts(otherHosts: string[]): string {
  return `the app saved in .modelence/project.json is for ${otherHosts.join(', ')}, not this Studio.`;
}

/*
  The flags that aim a printed follow-up command (`builds logs`, `env list`)
  at the same app, environment and Studio as the command that printed it.
*/
export function describeTargetFlags({
  app,
  env,
  host,
}: {
  app?: string;
  env?: string;
  host?: string;
}): string {
  return [env && `--env ${env}`, app && `--app ${app}`, host && `--host ${host}`]
    .filter(Boolean)
    .join(' ');
}
