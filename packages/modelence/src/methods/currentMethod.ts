import { AsyncLocalStorage } from 'node:async_hooks';

/*
  The name of the method whose handler is running, for code a handler calls
  that needs to know which method it serves without every caller passing it
  down, such as an audit log written from a shared access check.
*/
const storage = new AsyncLocalStorage<string>();

export function runInMethod<T>(name: string, fn: () => T): T {
  return storage.run(name, fn);
}

/**
 * Returns the name of the query or mutation whose handler is running, such
 * as `todos.create`, or `null` outside one (a route, a cron job, startup).
 *
 * For a live query, this covers its handler, not the `fetch` and `watch`
 * functions of the `LiveData` it returns, which run later.
 *
 * @example
 * ```ts
 * import { getCurrentMethodName } from 'modelence/server';
 *
 * export async function requireProjectAccess(projectId: string, user: UserInfo) {
 *   await dbAccessLog.insertOne({ projectId, userId: user.id, method: getCurrentMethodName() });
 * }
 * ```
 */
export function getCurrentMethodName(): string | null {
  return storage.getStore() ?? null;
}
