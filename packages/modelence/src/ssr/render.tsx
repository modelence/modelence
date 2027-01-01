import React from 'react';
import { renderToPipeableStream, type PipeableStream } from 'react-dom/server';
import { Writable } from 'node:stream';
import {
  QueryClient,
  QueryClientProvider,
  dehydrate,
  type DefaultOptions,
} from '@tanstack/react-query';
import { serializeQueryState } from './queryState';
import { AppProvider } from '../client/AppProvider';
import { ModelenceQueryProvider, _setSsrQueryClientResolver } from '../client/queryProvider';
import { SsrShellMarker, SSR_SHELL_MARKER_ID } from '../client/ssrShellMarker';
import { getSsrContext, runWithSsrContext } from './context';
import { callInProcessMethod } from './callInProcess';
import type { Context } from '../methods/types';
import {
  _parseSessionUser,
  _setSsrSessionResolver,
  type SessionInitPayload,
} from '../client/session';
import { _setSsrConfigResolver } from '../config/client';
import type { ConfigKey, Configs } from '../config/types';
import type { SsrRouter } from '../client/renderApp';

const sessionResolver = () => {
  const ctx = getSsrContext();
  if (!ctx) {
    return null;
  }
  return _parseSessionUser(ctx.session.user);
};

const configResolver = (key: ConfigKey) => {
  const ctx = getSsrContext();
  if (!ctx) {
    return undefined;
  }
  return ctx.session.configs[key]?.value;
};

const queryClientResolver = () => getSsrContext()?.queryClient ?? null;

function ensureSsrResolversInstalled() {
  _setSsrSessionResolver(sessionResolver);
  _setSsrConfigResolver(configResolver);
  _setSsrQueryClientResolver(queryClientResolver);
}

type QueryClientLike = {
  getQueryCache: () => unknown;
  defaultQueryOptions: () => unknown;
  getDefaultOptions?: () => DefaultOptions;
};

function isQueryClientLike(value: unknown): value is QueryClientLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as QueryClientLike).getQueryCache === 'function' &&
    typeof (value as QueryClientLike).defaultQueryOptions === 'function'
  );
}

function isQueryProviderElement(
  element: React.ReactElement<{ client?: unknown; children?: React.ReactNode }>
): boolean {
  const { type, props } = element;
  if (!isQueryClientLike(props?.client)) {
    return false;
  }
  if (type === QueryClientProvider || type === ModelenceQueryProvider) {
    return true;
  }
  if (typeof type === 'function') {
    return type.name === 'QueryClientProvider' || type.name === 'ModelenceQueryProvider';
  }
  return false;
}

function findCustomQueryClientDefaultOptions(node: React.ReactNode): DefaultOptions | undefined {
  if (node === undefined || node === null || typeof node === 'boolean') {
    return undefined;
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findCustomQueryClientDefaultOptions(child);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }
  if (!React.isValidElement<{ client?: unknown; children?: React.ReactNode }>(node)) {
    return undefined;
  }
  if (isQueryProviderElement(node)) {
    const client = node.props.client as QueryClientLike;
    if (typeof client.getDefaultOptions === 'function') {
      return client.getDefaultOptions();
    }
  }
  return findCustomQueryClientDefaultOptions(node.props.children);
}

function mapReactChildren(children: React.ReactNode, queryClient: QueryClient): React.ReactNode {
  if (children === undefined || children === null || typeof children === 'boolean') {
    return children;
  }
  if (!Array.isArray(children)) {
    return replaceSsrQueryClientProviders(children, queryClient);
  }
  return React.Children.map(children, (child) =>
    replaceSsrQueryClientProviders(child, queryClient)
  );
}

// Replace any static custom <QueryClientProvider client={singleton}> in routesElement
// with the per-request SSR QueryClient so requests never share cached query data
// or write outside the dehydrated SSR client.
function replaceSsrQueryClientProviders(
  node: React.ReactNode,
  queryClient: QueryClient
): React.ReactNode {
  if (!React.isValidElement<{ client?: unknown; children?: React.ReactNode }>(node)) {
    if (Array.isArray(node)) {
      return React.Children.map(node, (child) =>
        replaceSsrQueryClientProviders(child, queryClient)
      );
    }
    return node;
  }

  const nextChildren = mapReactChildren(node.props.children, queryClient);
  const isProvider = isQueryProviderElement(node) && node.props.client !== queryClient;

  if (!isProvider && nextChildren === node.props.children) {
    return node;
  }

  const nextProps = isProvider ? { client: queryClient } : undefined;
  return node.props.children !== undefined
    ? React.cloneElement(node, nextProps, nextChildren)
    : React.cloneElement(node, nextProps);
}

export class SsrClientDisconnectedError extends Error {
  cause?: unknown;

  constructor(
    message = 'SSR response stream closed before streaming completed',
    options?: { cause?: unknown }
  ) {
    super(message);
    this.name = 'SsrClientDisconnectedError';
    if (options && 'cause' in options) {
      this.cause = options.cause;
    }
  }
}

export type SsrRenderOptions = {
  callContext: Context;
  loadingElement: React.ReactNode;
  routesElement: React.ReactNode;
  router?: SsrRouter;
  location?: string;
};

export type SsrPipeOptions = {
  onPreamble?: (preambleHtml: string) => void;
};

export type SsrStreamHandle = {
  /** Session bootstrap payload — inline before the shell flushes. */
  sessionState: string;
  /** Pipe React's HTML into `destination`. Resolves when streaming finishes. */
  pipe: (destination: Writable, options?: SsrPipeOptions) => Promise<void>;
  /** Dehydrated query state. Only call after `pipe()` resolves. */
  getQueryState: () => string;
};

export type SsrStreamOptions = SsrRenderOptions & {
  /** Fires when the shell is ready. */
  onShellReady?: () => void;
  /** Non-fatal SSR errors (Suspense fallbacks, etc.). */
  onError?: (error: unknown) => void;
  waitForAll?: boolean;
  /** Aborts the render when the client disconnects before `pipe()` is called. */
  signal?: AbortSignal;
};

/**
 * Some boundaries never resolve on the server (live queries stay pending by
 * design), and link preview bots give up quickly.
 * @internal Exported for testing.
 */
export const WAIT_FOR_ALL_TIMEOUT_MS = 3000;

const SHELL_MARKER_BYTES = Buffer.from(`<template id="${SSR_SHELL_MARKER_ID}"></template>`, 'utf8');

export async function renderSsrTreeStream(options: SsrStreamOptions): Promise<SsrStreamHandle> {
  const {
    callContext,
    loadingElement,
    routesElement,
    router,
    location,
    onShellReady,
    onError,
    waitForAll = false,
    signal,
  } = options;

  ensureSsrResolversInstalled();

  const sessionPayload = await callInProcessMethod<SessionInitPayload>(
    '_system.session.init',
    {},
    callContext
  );

  if (signal?.aborted) {
    throw new SsrClientDisconnectedError('SSR client disconnected before rendering started');
  }

  const routedTree = router ? router({ children: routesElement, location }) : routesElement;
  const userDefaultOptions = findCustomQueryClientDefaultOptions(routedTree);
  const queryClient = new QueryClient({
    defaultOptions: {
      ...userDefaultOptions,
      queries: {
        ...userDefaultOptions?.queries,
        retry: false,
        gcTime: 0,
      },
    },
  });
  const isolatedRoutedTree = replaceSsrQueryClientProviders(routedTree, queryClient);

  const tree = (
    <>
      <SsrShellMarker server />
      <AppProvider loadingElement={loadingElement}>
        <ModelenceQueryProvider client={queryClient}>{isolatedRoutedTree}</ModelenceQueryProvider>
      </AppProvider>
    </>
  );

  let streamRef: PipeableStream | null = null;
  let waitForAllTimer: ReturnType<typeof setTimeout> | undefined;
  let onSignalAbort: (() => void) | undefined;
  // Resolves once React renders above-fallback content (with `waitForAll`,
  // once every boundary has resolved or the wait times out); rejects on shell
  // errors so the caller can fall back to a static response, and when the
  // client disconnects.
  const shellReady = new Promise<PipeableStream>((resolve, reject) => {
    // Run the render inside the SSR context so components can resolve
    // session/config/query state from the per-request scope.
    runWithSsrContext(
      {
        callContext,
        queryClient,
        session: {
          user: sessionPayload.user,
          configs: (sessionPayload.configs as Configs) ?? {},
        },
      },
      () => {
        const ready = () => {
          streamRef = stream;
          resolve(stream);
        };
        const stream = renderToPipeableStream(tree, {
          onShellReady() {
            onShellReady?.();
            if (waitForAll) {
              waitForAllTimer = setTimeout(ready, WAIT_FOR_ALL_TIMEOUT_MS);
            } else {
              ready();
            }
          },
          onAllReady() {
            if (waitForAll) {
              ready();
            }
          },
          onShellError(error) {
            reject(error);
          },
          onError(error) {
            onError?.(error);
          },
        });
        onSignalAbort = () => {
          const error = new SsrClientDisconnectedError(
            'SSR client disconnected before piping started'
          );
          // Reject first: aborting also reports shell errors and readiness.
          reject(error);
          stream.abort(error);
        };
        signal?.addEventListener('abort', onSignalAbort);
      }
    );
  });

  let queryClientCleared = false;
  const clearQueryClient = () => {
    if (!queryClientCleared) {
      queryClientCleared = true;
      queryClient.clear();
    }
  };

  // Await so shell errors surface before the caller starts piping.
  try {
    await shellReady;
  } catch (error) {
    clearQueryClient();
    throw error;
  } finally {
    clearTimeout(waitForAllTimer);
    // From here on, `pipe()` handles disconnects.
    if (onSignalAbort) {
      signal?.removeEventListener('abort', onSignalAbort);
    }
  }

  let queryStateJson: string | null = null;

  const pipe = (destination: Writable, pipeOptions: SsrPipeOptions = {}): Promise<void> => {
    return new Promise((resolve, reject) => {
      if (!streamRef) {
        clearQueryClient();
        reject(new Error('SSR stream was not initialized'));
        return;
      }

      const stream = streamRef;

      if (destination.destroyed || destination.writableEnded) {
        const error = new SsrClientDisconnectedError(
          'SSR response stream closed before piping started'
        );
        try {
          stream.abort(error);
        } finally {
          clearQueryClient();
          reject(error);
        }
        return;
      }

      let settled = false;
      // Track actual 'close' delivery rather than `destination.closed`, which Node
      // can flip to true before queued nextTick 'error' events are emitted.
      let destinationClosed = false;

      const cleanupListeners = () => {
        destination.off('close', onDestinationClose);
        destination.off('error', onDestinationError);
      };

      const cleanupErrorAfterClose = () => {
        if (destinationClosed) {
          destination.off('error', onDestinationError);
          return;
        }
        destination.once('close', () => {
          destinationClosed = true;
          destination.off('error', onDestinationError);
        });
      };

      const abortAndFail = (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        destination.off('close', onDestinationClose);
        cleanupErrorAfterClose();
        passthrough.destroy();
        try {
          stream.abort(error);
        } finally {
          clearQueryClient();
          reject(error);
        }
      };

      // React's first flush is `preamble + marker + shell`, possibly over
      // several writes: buffer bytes until the marker shows up.
      let pending: Buffer | null = Buffer.alloc(0);

      type Done = (err?: Error | null) => void;

      const writeOut = (chunk: Buffer, done: Done) => {
        if (chunk.length === 0) {
          done();
          return;
        }
        destination.write(chunk, (err) => done(err ?? undefined));
      };

      // Hands the preamble to the caller, then writes the start of the shell.
      const flushPreamble = (preamble: Buffer, shellStart: Buffer, done: Done) => {
        pending = null;
        try {
          if (pipeOptions.onPreamble) {
            pipeOptions.onPreamble(preamble.toString('utf8'));
          } else if (preamble.length > 0) {
            destination.write(preamble);
          }
        } catch (error) {
          done(error as Error);
          return;
        }
        writeOut(shellStart, done);
      };

      // react-dom calls `destination.end()` when done. The caller still needs
      // to write the epilogue + query state, so wrap with a passthrough whose
      // `final()` resolves the pipe promise without closing the response.
      const passthrough = new Writable({
        write(chunk: Buffer | string, _encoding, callback) {
          if (settled) {
            callback();
            return;
          }
          const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
          if (pending === null) {
            writeOut(bytes, callback);
            return;
          }
          const buffered: Buffer = Buffer.concat([pending, bytes]);
          const markerIndex = buffered.indexOf(SHELL_MARKER_BYTES);
          if (markerIndex === -1) {
            pending = buffered;
            callback();
            return;
          }
          flushPreamble(
            buffered.subarray(0, markerIndex),
            buffered.subarray(markerIndex + SHELL_MARKER_BYTES.length),
            callback
          );
        },
        final(callback) {
          if (settled) {
            callback();
            return;
          }
          const finish: Done = (err) => {
            if (err) {
              callback(err);
              return;
            }
            try {
              queryStateJson = serializeQueryState(dehydrate(queryClient));
            } catch (serializeError) {
              callback(
                serializeError instanceof Error ? serializeError : new Error(String(serializeError))
              );
              return;
            } finally {
              clearQueryClient();
            }
            settled = true;
            cleanupListeners();
            callback();
            resolve();
          };

          if (pending === null) {
            finish();
            return;
          }
          // Marker never seen: send what we have rather than drop it.
          flushPreamble(Buffer.alloc(0), pending, finish);
        },
      });

      const onDestinationClose = () => {
        destinationClosed = true;
        abortAndFail(new SsrClientDisconnectedError());
      };

      const onDestinationError = (err: Error) => {
        abortAndFail(new SsrClientDisconnectedError(undefined, { cause: err }));
      };

      passthrough.on('error', (err) => {
        if (settled) {
          return;
        }
        const disconnected = destination.destroyed || destination.writableEnded;
        abortAndFail(
          disconnected ? new SsrClientDisconnectedError(undefined, { cause: err }) : err
        );
        destination.destroy();
      });
      destination.on('close', onDestinationClose);
      destination.on('error', onDestinationError);

      stream.pipe(passthrough);
    });
  };

  return {
    sessionState: JSON.stringify({ session: sessionPayload }),
    pipe,
    getQueryState: () => {
      if (queryStateJson === null) {
        throw new Error('getQueryState() called before stream finished');
      }
      return queryStateJson;
    },
  };
}
