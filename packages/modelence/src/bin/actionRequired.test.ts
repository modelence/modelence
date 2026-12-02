import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTION_REQUIRED_EXIT_CODE, ActionRequiredError, exitWithError } from './actionRequired';

class Exited extends Error {
  constructor(public readonly code: number | undefined) {
    super(`exit ${code}`);
  }
}

const print = vi.fn();

beforeEach(() => {
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Exited(code === undefined || code === null ? undefined : Number(code));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  print.mockReset();
});

function exitCodeOf(error: unknown): number | undefined {
  try {
    exitWithError('Deploy', error, print);
  } catch (exited) {
    return (exited as Exited).code;
  }
  return undefined;
}

describe('exitWithError', () => {
  // An agent tells "approve, then run again" from a broken command.
  it('exits with its own code and no "failed" when a person has to act', () => {
    expect(exitCodeOf(new ActionRequiredError('Open the link, then run it again.'))).toBe(
      ACTION_REQUIRED_EXIT_CODE
    );
    expect(print).toHaveBeenCalledWith('Open the link, then run it again.');
  });

  it('reports anything else as a failure', () => {
    expect(exitCodeOf(new Error('Upload refused'))).toBe(1);
    expect(print).toHaveBeenCalledWith('Deploy failed: Upload refused');
  });
});
