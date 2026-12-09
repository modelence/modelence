/*
  A command that stopped for a person rather than failed: a sign-in to
  approve in the browser, a production deploy to confirm, an environment to
  name, or a deploy that goes on while its login is renewed. The message
  says what to do next, usually to run the same command again once the
  person has acted. It exits with its own code, without "failed", so an
  agent tells it apart from a broken command instead of giving up or
  starting to change things.
*/

export const ACTION_REQUIRED_EXIT_CODE = 2;

export class ActionRequiredError extends Error {}

// The top-level handler of a command: the exit code tells the two apart.
export function exitWithError(
  command: string,
  error: unknown,
  print: (message: string) => void
): never {
  if (error instanceof ActionRequiredError) {
    print(error.message);
    process.exit(ACTION_REQUIRED_EXIT_CODE);
  }
  print(`${command} failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
