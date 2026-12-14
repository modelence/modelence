type LogLevel = 'error' | 'info' | 'debug' | '';

// Secret-bearing keys to scrub before args, a query or a body is logged.
// Matched case-insensitively as a substring (`authToken` matches `token`).
const SENSITIVE_KEYS = ['token', 'password', 'secret', 'nonce', 'code'];

/**
 * Deep-copies `value`, replacing any {@link SENSITIVE_KEYS} match with
 * `'[redacted]'`. Non-object values pass through unchanged.
 */
export function redactSensitive(value: unknown): unknown {
  if (!value || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(redactSensitive);
  }
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const isSensitive = SENSITIVE_KEYS.some((k) => key.toLowerCase().includes(k));
    result[key] = isSensitive ? '[redacted]' : redactSensitive(val);
  }
  return result;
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
