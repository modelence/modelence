import { ActionRequiredError } from './actionRequired';
import type { AppRef, LoginEnvironment } from './authCache';
import { describeTargetFlags } from './deployTarget';
import { isAgentShell } from './terminal';

/*
  Which environment `modelence deploy` goes to, and when it stops first.

  Without --env, a new project (no app recorded or named) deploys to
  production, created on the sign-in page, so a first `npx modelence@latest
  deploy` just works. Once the project has an app, a deploy without --env
  stops and lists its environments: it never picks one, not even the only
  one, since an agent setting up staging that forgets --env would overwrite
  production.

  In an agent's shell every deploy also stops once, before anything is
  built, until the user has confirmed it (--confirm): the agent tells them
  where it goes and what it changes first. Every environment, since a name
  tells nothing (production may be called `live` or `main`). That is a rule
  for the agent to follow, not a lock; for one, approve an environment as
  read only on the sign-in page, and Studio refuses every deploy there.
*/

export const NEW_PROJECT_ENV = 'production';

export const NEVER_PICKS = 'Deploys never pick the environment for you.';

/*
  Where the person or agent passes --env. The login lists only the
  environments approved on the sign-in page, not every one the app has, so
  the message says what the login covers rather than what the app has.
*/
export function describeEnvironmentChoice(environments: LoginEnvironment[]): string {
  const aliases = environments.map((environment) => environment.alias);
  const covered = aliases.length > 0 ? `The login for this app covers ${aliases.join(', ')}. ` : '';
  return (
    `${covered}Pass --env with the environment to deploy to. Another of the app's environments, ` +
    `or a new name to create one, signs in again to allow it. ${NEVER_PICKS}`
  );
}

export interface ConfirmOptions {
  app?: string;
  host?: string;
  // The user confirmed this deploy's app and environment.
  confirm?: boolean;
  // Accepted by released CLIs and still, but it confirms nothing (see modelence.ts).
  yes?: boolean;
}

export class DeployConfirmationError extends ActionRequiredError {
  constructor(envAlias: string, { app, host, yes }: ConfirmOptions, appRef: AppRef) {
    const target = describeTargetFlags({ app, env: envAlias, host });
    const appName = app ?? (appRef.appId ? 'the app in .modelence/project.json' : 'a new app');
    super(
      [
        `This deploys to ${envAlias} of ${appName}. Nothing was built or uploaded.`,
        'Before deploying, tell the user:',
        `  - where it goes: ${appName}, environment ${envAlias};`,
        '  - what it changes: the commits and files since the version running there, if any.',
        `    npx modelence@latest builds list ${target} shows its commit; git log <commit>..HEAD lists what is new.`,
        'Once they confirm, run the same command again with --confirm.',
        ...(yes ? ['--yes does not confirm a deploy; only --confirm does.'] : []),
      ].join('\n')
    );
    this.name = 'DeployConfirmationError';
  }
}

/*
  Before any sign-in or build, so an unconfirmed deploy costs nothing. Only
  in an agent's shell: a person at the terminal typed the target
  themselves, and CI deploys what its pipeline was approved to.
*/
export function assertDeployConfirmed(
  envAlias: string,
  options: ConfirmOptions,
  appRef: AppRef
): void {
  if (options.confirm || !isAgentShell()) {
    return;
  }
  throw new DeployConfirmationError(envAlias, options, appRef);
}
