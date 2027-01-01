'use client';

import { QueryClient, hashKey } from '@tanstack/react-query';
import { ACCESS_REVOKED_ERROR, LIVE_QUERY_SSR_DIGEST } from '../live-query/constants';
import { callMethod } from './method';
import { startWebsockets, subscribeLiveQuery, reconnectWebsockets } from '../websocket/client';

type Args = Record<string, unknown>;

interface Subscription {
  unsubscribe: () => void;
  latest?: { data: unknown };
  resolvers: Set<{
    resolve: (data: unknown) => void;
    reject: (error: Error) => void;
  }>;
}

class LiveQuerySsrError extends Error {
  readonly digest = LIVE_QUERY_SSR_DIGEST;

  constructor() {
    super('Modelence: live queries only load in the browser');
  }
}

let queryClientRef: QueryClient | null = null;
let cacheUnsubscribe: (() => void) | null = null;
let websocketsStarted = false;
const subscriptions = new Map<string, Subscription>();

/**
 * Connects a `QueryClient` to Modelence's live-query layer. Auto-called by
 * `<ModelenceQueryProvider>`; only call manually if you mount your own
 * `<QueryClientProvider>`.
 *
 * Note: WebSocket setup is deferred until the first `modelenceLiveQuery`
 * call, so apps that only use `modelenceQuery`/`modelenceMutation` never
 * open a socket.
 */
export function connectModelenceQueryClient(queryClient: QueryClient) {
  if (queryClientRef === queryClient) {
    return;
  }

  if (queryClientRef) {
    disconnectModelenceQueryClient();
  }

  queryClientRef = queryClient;

  cacheUnsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (event.type === 'removed') {
      const subscriptionKey = hashKey(event.query.queryKey);
      const sub = subscriptions.get(subscriptionKey);
      if (sub) {
        if (sub.resolvers.size > 0) {
          const cancelError = new Error('Query was removed from cache');
          sub.resolvers.forEach((r) => r.reject(cancelError));
          sub.resolvers.clear();
        }
        sub.unsubscribe();
        subscriptions.delete(subscriptionKey);
      }
    }
  });
}

/**
 * Whether a `QueryClient` is already connected to the live-query layer.
 * `renderApp` uses this to avoid injecting its own `<ModelenceQueryProvider>`
 * when the app already mounts its own provider and connects it beforehand.
 */
export function hasConnectedQueryClient(): boolean {
  return queryClientRef !== null;
}

export function disconnectModelenceQueryClient() {
  if (cacheUnsubscribe) {
    cacheUnsubscribe();
    cacheUnsubscribe = null;
  }
  subscriptions.forEach((sub) => sub.unsubscribe());
  subscriptions.clear();
  queryClientRef = null;
  websocketsStarted = false;
}

/** Revalidate all cached queries when restored from BFCache (`event.persisted === true`). */
export function revalidateModelenceQueries() {
  if (websocketsStarted) {
    reconnectWebsockets();
  }
  if (queryClientRef) {
    void queryClientRef.invalidateQueries();
  }
}

/** @deprecated Use `connectModelenceQueryClient(queryClient)` instead. */
export class ModelenceQueryClient {
  connect(queryClient: QueryClient) {
    connectModelenceQueryClient(queryClient);
  }
}

/**
 * @example
 * ```tsx
 * const { data } = useQuery(modelenceQuery('todo.getAll'));
 * ```
 */
export function modelenceQuery<T = unknown>(methodName: string, args: Args = {}) {
  return {
    queryKey: [methodName, args],
    queryFn: () => callMethod<T>(methodName, args),
  };
}

/**
 * Live query — data updates in real time as the underlying collection changes.
 * Requires a `QueryClient` connected via `<ModelenceQueryProvider>` or
 * `connectModelenceQueryClient(...)`.
 */
export function modelenceLiveQuery<T = unknown>(methodName: string, args: Args = {}) {
  const queryKey = ['live', methodName, args] as const;
  const subscriptionKey = hashKey(queryKey);

  return {
    queryKey,
    queryFn: () =>
      new Promise<T>((resolve, reject) => {
        // Live queries are WebSocket subscriptions — no server snapshot. Reject
        // on the server so Suspense sends its fallback and the stream finishes;
        // the client renders the boundary after hydration.
        if (typeof window === 'undefined') {
          reject(new LiveQuerySsrError());
          return;
        }

        if (!queryClientRef) {
          const error = new Error(
            'Modelence: connect a QueryClient before using modelenceLiveQuery(). Mount <ModelenceQueryProvider> or call connectModelenceQueryClient().'
          );
          console.error('[Modelence]', error.message);
          reject(error);
          return;
        }

        if (!websocketsStarted) {
          startWebsockets();
          websocketsStarted = true;
        }

        let sub = subscriptions.get(subscriptionKey);

        if (!sub) {
          const unsubscribe = subscribeLiveQuery<T>(
            methodName,
            args,
            (data) => {
              const currentSub = subscriptions.get(subscriptionKey);
              if (currentSub) {
                currentSub.latest = { data };
              }

              if (currentSub?.resolvers.size) {
                currentSub.resolvers.forEach((r) => r.resolve(data));
                currentSub.resolvers.clear();
              }

              if (queryClientRef) {
                queryClientRef.setQueryData(queryKey, data);
              }
            },
            (error, details) => {
              const currentSub = subscriptions.get(subscriptionKey);
              if (currentSub) {
                const isAccessLost = error === ACCESS_REVOKED_ERROR || details?.isResubscribe;
                // One update failed to load, but the server keeps the subscription open
                // and sends the next one. Unsubscribing here would freeze the query on
                // its current data.
                if (currentSub.latest && !isAccessLost) {
                  return;
                }

                if (currentSub.resolvers.size) {
                  currentSub.resolvers.forEach((r) => r.reject(new Error(error)));
                  currentSub.resolvers.clear();
                }
                currentSub.unsubscribe();
                subscriptions.delete(subscriptionKey);

                // Nothing is pending to reject once data has arrived, so the query
                // would keep showing old data. Refetch to subscribe with the current
                // token; if that is refused too, the query reports the error.
                if (currentSub.latest) {
                  void queryClientRef?.invalidateQueries({ queryKey, exact: true });
                }
              }
            }
          );

          sub = { unsubscribe, resolvers: new Set() };
          subscriptions.set(subscriptionKey, sub);
        }

        // A refetch of a running subscription gets no new frame until the data
        // changes, so it settles with the last value instead of waiting for one.
        if (sub.latest) {
          resolve(sub.latest.data as T);
          return;
        }

        // Shared map stores resolvers across `T` instantiations; erase the union.
        sub.resolvers.add({
          resolve: resolve as (data: unknown) => void,
          reject,
        });
      }),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnMount: false,
    refetchOnReconnect: false,
    gcTime: 0,
  };
}

export function modelenceMutation<T = unknown>(methodName: string, defaultArgs: Args = {}) {
  return {
    mutationFn: (variables: Args = {}) =>
      callMethod<T>(methodName, { ...defaultArgs, ...variables }),
  };
}

export type ModelenceQueryKey<T extends string, U extends Args = Args> = readonly [T, U];

/** Builds a query key matching `modelenceQuery(...)` for cache operations. */
export function createQueryKey<T extends string, U extends Args = Args>(
  methodName: T,
  args: U = {} as U
): ModelenceQueryKey<T, U> {
  return [methodName, args] as const;
}
