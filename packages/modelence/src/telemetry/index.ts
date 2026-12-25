type LogLevel = 'error' | 'info' | 'debug' | '';

// Secret-bearing keys to scrub before args, a query or a body is logged.
// Matched case-insensitively as a substring (`authToken` matches `token`).
const SENSITIVE_KEYS = ['token', 'password', 'secret', 'nonce', 'code'];

/**
 * Deep-copies `value`, replacing any {@link SENSITIVE_KEYS} match with
 * `'[redacted]'`. Cycles become `'[Circular]'`. Non-object values pass through unchanged.
 */
export function redactSensitive(value: unknown): unknown {
  const ancestors = new WeakSet<object>();

  function copy(input: unknown): unknown {
    if (!input || typeof input !== 'object') {
      return input;
    }
    if (ancestors.has(input)) {
      return '[Circular]';
    }

    ancestors.add(input);
    const result = Array.isArray(input)
      ? input.map(copy)
      : Object.fromEntries(
          Object.keys(input).map((key) => {
            const lower = key.toLowerCase();
            const sensitive = SENSITIVE_KEYS.some((k) => lower.includes(k));
            return [key, sensitive ? '[redacted]' : copy((input as Record<string, unknown>)[key])];
          })
        );
    // A shared object in another branch is not a cycle.
    ancestors.delete(input);
    return result;
  }

  return copy(value);
}

/**
 * Gets the logging level for console logs based on the MODELENCE_LOG_LEVEL environment variable.
 *
 * Logs go to stdout/stderr only, where the hosting infrastructure (e.g. CloudWatch
 * via the container log driver) picks them up.
 *
 * @returns The log level ('error' | 'info' | 'debug'), defaulting to 'info'
 */
function getLogLevel(): LogLevel {
  return (process.env.MODELENCE_LOG_LEVEL as LogLevel) || 'info';
}

export function logDebug(message: string, args: object) {
  if (getLogLevel() === 'debug') {
    console.debug(message, args);
  }
}

export function logInfo(message: string, args: object) {
  if (['debug', 'info'].includes(getLogLevel())) {
    console.info(message, args);
  }
}

export function logError(message: string, args: object) {
  if (['debug', 'info', 'error'].includes(getLogLevel())) {
    console.error(message, args);
  }
}

interface WrappedTransaction {
  end(result?: string, context?: Record<string, unknown>): void;
  setContext(context: Record<string, unknown>): void;
}

/**
 * @deprecated Records nothing. Transactions went to Elastic APM, which Modelence
 * Cloud no longer runs: Cloud records every request to the app itself, and an
 * app can send its own OpenTelemetry to a telemetry resource. Kept so existing
 * calls keep working; it will be removed in a future major version.
 */
export function startTransaction(
  _type: 'method' | 'cron' | 'ai' | 'custom' | 'route',
  _name: string,
  _context?: Record<string, unknown>
): WrappedTransaction {
  return {
    end: () => {
      // Nothing is recorded.
    },
    setContext: () => {
      // Nothing is recorded.
    },
  };
}

/**
 * Turns a thrown non-Error value into a message. `String()` itself throws for
 * values such as `Object.create(null)`, and this runs inside catch blocks, where
 * a second throw would hide the original error.
 */
function describeThrownValue(value: unknown): string {
  try {
    return String(value);
  } catch {
    return 'Unknown error';
  }
}

/**
 * Prints an error, with its stack, to stderr, where Modelence Cloud's Logs page
 * shows it. A thrown non-Error value is wrapped in an Error first.
 *
 * @deprecated Use {@link logError}, which follows `MODELENCE_LOG_LEVEL` and takes
 * context: `logError('Payment failed:', { error, orderId })`. This used to send
 * errors to Elastic APM, which Modelence Cloud no longer runs. Kept so existing
 * calls keep working; it will be removed in a future major version.
 */
export function captureError(error: unknown): void {
  const cause = error instanceof Error ? error : new Error(describeThrownValue(error));
  console.error(cause);
}
