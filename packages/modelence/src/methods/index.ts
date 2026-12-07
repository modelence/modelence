import { requireServer } from '../utils';
import { startTransaction, captureError, redactSensitive } from '@/telemetry';
import { requireAccess } from '../auth/role';
import { Method, MethodDefinition, MethodType, Args, Context } from './types';
import { LiveData } from '../live-query';

// No prototype, so names like 'constructor' or 'toString' are not seen as already defined.
const methods: Record<string, Method<unknown>> = Object.create(null);

export function createQuery<T extends unknown[]>(name: string, methodDef: MethodDefinition<T>) {
  requireServer();
  validateMethodName(name);
  return _createMethodInternal('query', name, methodDef);
}

export function createMutation<T extends unknown[]>(name: string, methodDef: MethodDefinition<T>) {
  requireServer();
  validateMethodName(name);
  return _createMethodInternal('mutation', name, methodDef);
}

export function _createSystemQuery<T extends unknown[]>(
  name: string,
  methodDef: MethodDefinition<T>
) {
  requireServer();
  validateSystemMethodName(name);
  return _createMethodInternal('query', name, methodDef);
}

export function _createSystemMutation<T extends unknown[]>(
  name: string,
  methodDef: MethodDefinition<T>
) {
  requireServer();
  validateSystemMethodName(name);
  return _createMethodInternal('mutation', name, methodDef);
}

function validateMethodName(name: string) {
  if (name.toLowerCase().startsWith('_system.')) {
    throw new Error(`Method name cannot start with a reserved prefix: '_system.' (${name})`);
  }
}

function validateSystemMethodName(name: string) {
  if (!name.toLowerCase().startsWith('_system.')) {
    throw new Error(`System method name must start with a prefix: '_system.' (${name})`);
  }
}

function _createMethodInternal<T = unknown>(
  type: MethodType,
  name: string,
  methodDef: MethodDefinition<T>
) {
  requireServer();

  if (methods[name]) {
    throw new Error(`Method with name '${name}' is already defined.`);
  }

  const handler = typeof methodDef === 'function' ? methodDef : methodDef.handler;
  const permissions = typeof methodDef === 'function' ? [] : (methodDef.permissions ?? []);
  methods[name] = { type, name, handler, permissions };
}

export async function runMethod(name: string, args: Args, context: Context) {
  requireServer();

  const method = methods[name];
  if (!method) {
    throw new Error(`Method with name '${name}' is not defined.`);
  }
  const { type, handler } = method;

  const transaction = startTransaction('method', `method:${name}`, {
    type,
    args: redactSensitive(args),
  });

  let response;
  try {
    requireAccess(context.roles, method.permissions);
    response = await handler(args, context);
  } catch (error) {
    captureError(error instanceof Error ? error : new Error(String(error)));
    transaction.end('error');
    throw error;
  }

  transaction.end();

  return response;
}

/**
 * Run a method as a live query.
 * The handler should return a LiveData object with fetch and watch functions.
 */
export async function runLiveMethod(name: string, args: Args, context: Context): Promise<LiveData> {
  requireServer();

  const method = methods[name];
  if (!method) {
    throw new Error(`Method with name '${name}' is not defined.`);
  }
  const { type, handler } = method;

  if (type !== 'query') {
    throw new Error(`Live methods are only supported for queries`);
  }

  const transaction = startTransaction('method', `method:${name}:live`, {
    type,
    args: redactSensitive(args),
  });

  let result;
  try {
    requireAccess(context.roles, method.permissions);

    result = await handler(args, context);

    if (!(result instanceof LiveData)) {
      throw new Error(
        `Live query handler for '${name}' must return a LiveData object with fetch and watch functions. See https://docs.modelence.com/live-queries`
      );
    }
  } catch (error) {
    captureError(error instanceof Error ? error : new Error(String(error)));
    transaction.end('error');
    throw error;
  }

  transaction.end();

  return result;
}
