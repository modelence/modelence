import React from 'react';
import { renderToPipeableStream, type PipeableStream } from 'react-dom/server';
import { Writable } from 'node:stream';
import { QueryClient, dehydrate } from '@tanstack/react-query';
import { serializeQueryState } from './queryState';
import { AppProvider } from '../client/AppProvider';
import { ModelenceQueryProvider } from '../client/queryProvider';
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

function ensureSsrResolversInstalled() {
  _setSsrSessionResolver(sessionResolver);
  _setSsrConfigResolver(configResolver);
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

export type SsrStreamHandle = {
  /** Session bootstrap payload — inline before the shell flushes. */
  sessionState: string;
  /** Pipe React's HTML into `destination`. Resolves when streaming finishes. */
  pipe: (destination: Writable) => Promise<void>;
  /** Dehydrated query state. Only call after `pipe()` resolves. */
  getQueryState: () => string;
};

export type SsrStreamOptions = SsrRenderOptions & {
  /** Fires when the shell is flushed; caller writes prelude + state here. */
  onShellReady?: () => void;
  /** Non-fatal SSR errors (Suspense fallbacks, etc.). */
  onError?: (error: unknown) => void;
};

export async function renderSsrTreeStream(options: SsrStreamOptions): Promise<SsrStreamHandle> {
  const { callContext, loadingElement, routesElement, router, location, onShellReady, onError } =
    options;

  ensureSsrResolversInstalled();

  const sessionPayload = await callInProcessMethod<SessionInitPayload>(
    '_system.session.init',
    {},
    callContext
  );

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: 0,
      },
    },
  });

  const routedTree = router ? router({ children: routesElement, location }) : routesElement;
  const tree = (
    <AppProvider loadingElement={loadingElement}>
      <ModelenceQueryProvider client={queryClient}>{routedTree}</ModelenceQueryProvider>
    </AppProvider>
  );

  let streamRef: PipeableStream | null = null;
  // Resolves with the stream once React renders above-fallback content;
  // rejects on shell errors so the caller can fall back to a static response.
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
        const stream = renderToPipeableStream(tree, {
          onShellReady() {
            streamRef = stream;
            onShellReady?.();
            resolve(stream);
          },
          onShellError(error) {
            reject(error);
          },
          onError(error) {
            onError?.(error);
          },
        });
        return stream;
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
  }

  let queryStateJson: string | null = null;

  const pipe = (destination: Writable): Promise<void> => {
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

      // react-dom calls `destination.end()` when done. The caller still needs
      // to write the epilogue + query state, so wrap with a passthrough whose
      // `final()` resolves the pipe promise without closing the response.
      const passthrough = new Writable({
        write(chunk, _encoding, callback) {
          if (settled) {
            callback();
            return;
          }
          destination.write(chunk, (err) => callback(err ?? undefined));
        },
        final(callback) {
          if (settled) {
            callback();
            return;
          }
          try {
            queryStateJson = serializeQueryState(dehydrate(queryClient));
          } catch (err) {
            callback(err instanceof Error ? err : new Error(String(err)));
            return;
          } finally {
            clearQueryClient();
          }
          settled = true;
          cleanupListeners();
          callback();
          resolve();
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
