import { ActionRequiredError } from './actionRequired';

/*
  What `modelence deploy --json` prints. Everything else the deploy writes
  goes to stderr then, so stdout is one JSON document.
*/

// One thing a deploy that waits for approval deletes, creates or restores.
export interface ApprovalChange {
  action: 'delete' | 'create' | 'restore';
  type: string;
  name: string;
}

/*
  Why a deploy waits for a person, in Studio's words. The CLI prints
  `message` as it is and passes `changes` on in --json, so Studio can change
  either without a CLI release.
*/
export interface DeployApproval {
  message: string;
  changes: ApprovalChange[];
}

// How far a deploy got while the command watched it.
export interface DeployOutcome {
  status: string;
  siteUrl: string | null;
  errors: string[];
}

export interface DeployReport extends DeployOutcome {
  app: string;
  env: string;
  environmentId: string;
  // Null from a Studio too old to have the status route.
  buildId: string | null;
  deploymentUrl: string;
  // Null when nothing had to be approved.
  approval: { url: string; message: string; changes: ApprovalChange[] } | null;
}

// Printed instead of a report when the command stopped before it had one.
export interface DeployErrorReport {
  error: string;
  // A person has to act (exit code 2), as opposed to a failure (exit code 1).
  actionRequired: boolean;
}

export function describeDeployError(error: unknown): DeployErrorReport {
  return {
    error: error instanceof Error ? error.message : String(error),
    actionRequired: error instanceof ActionRequiredError,
  };
}

// Sends what `run` prints to stderr, also what the build tools print.
export async function withStdoutOnStderr<T>(run: () => Promise<T>): Promise<T> {
  const write = process.stdout.write;
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof write;
  try {
    return await run();
  } finally {
    process.stdout.write = write;
  }
}
