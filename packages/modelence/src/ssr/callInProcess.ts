import { ModelenceError } from '../error';
import { runMethod } from '../methods';
import { sanitizeResult, getResponseTypeMap, reviveResponseTypes } from '../methods/serialize';
import type { Context, Args } from '../methods/types';
import { logError } from '@/telemetry';

// Invoke a method in-process and round-trip through the same JSON pipeline
// as the HTTP transport so SSR output matches the dehydrated query cache.
// The JSON.stringify/parse step is load-bearing: strips `undefined` props.
export async function callInProcessMethod<T = unknown>(
  methodName: string,
  args: Args,
  context: Context
): Promise<T> {
  let result: unknown;
  try {
    result = await runMethod(methodName, args, context);
  } catch (error) {
    // runMethod doesn't log, and React's onError during SSR doesn't print either,
    // so this is the one place a server render's method failure is printed.
    // Same rule as the HTTP handler: a 4xx ModelenceError is the caller's, not logged.
    if (!(error instanceof ModelenceError && error.status < 500)) {
      logError('Error calling method during SSR:', { error, methodName });
    }
    throw error;
  }
  const sanitized = sanitizeResult(result);
  const typeMap = getResponseTypeMap(sanitized);
  const serialized = JSON.stringify(sanitized);
  if (serialized === undefined) {
    return undefined as T;
  }
  const jsonRoundTripped = JSON.parse(serialized);
  return reviveResponseTypes(jsonRoundTripped, typeMap ?? undefined) as T;
}
