import { Socket } from 'socket.io';
import { z } from 'zod';
import { authenticate } from '../auth';
import { isAuthStillCurrent } from '../auth/revalidation';
import { runLiveMethod } from '../methods';
import { getResponseTypeMap, sanitizeResult } from '../methods/serialize';
import { ACCESS_REVOKED_ERROR } from './constants';
import { LiveQueryCleanup } from './context';
import { Context } from '@/methods/types';
import { logError } from '@/telemetry';

interface ActiveSubscription {
  cleanup: LiveQueryCleanup | null;
  aborted?: boolean;
}

const socketSubscriptions = new Map<string, Map<string, ActiveSubscription>>();

function getSocketSubs(socket: Socket): Map<string, ActiveSubscription> {
  let subs = socketSubscriptions.get(socket.id);
  if (!subs) {
    subs = new Map();
    socketSubscriptions.set(socket.id, subs);
  }
  return subs;
}

export async function handleSubscribeLiveQuery(socket: Socket, payload: unknown, ip?: string) {
  const parsed = z
    .object({
      subscriptionId: z.string().min(1),
      method: z.string().min(1),
      args: z.record(z.string(), z.unknown()).default({}),
      authToken: z.string().nullish(),
      clientInfo: z
        .object({
          screenWidth: z.number(),
          screenHeight: z.number(),
          windowWidth: z.number(),
          windowHeight: z.number(),
          pixelRatio: z.number(),
          orientation: z.string().nullable(),
        })
        .optional(),
    })
    .safeParse(payload);
  if (!parsed.success) {
    socket.emit('liveQueryError', {
      subscriptionId: null,
      error: `Invalid payload: ${parsed.error.message}`,
    });
    return;
  }
  const { subscriptionId, method, args, authToken, clientInfo } = parsed.data;

  const subs = getSocketSubs(socket);

  // Clean up any existing subscription with the same ID (handles reconnect race conditions)
  const existingSub = subs.get(subscriptionId);
  if (existingSub) {
    if (existingSub.cleanup) {
      try {
        existingSub.cleanup();
      } catch (err) {
        logError('[LiveQuery] Error cleaning up existing subscription', {
          subscriptionId,
          error: err,
        });
      }
    } else {
      // Subscription is still initializing - mark it for abort so it cleans up when ready
      existingSub.aborted = true;
    }
  }

  // Create placeholder entry BEFORE the async call so disconnect handler can find it
  const subscription: ActiveSubscription = { cleanup: null };
  subs.set(subscriptionId, subscription);

  try {
    // Subscriptions never return a session token, so do not save a new one.
    const { session, user, roles } = await authenticate(authToken ?? null, {
      persistNewSession: false,
    });

    const context: Context = {
      session,
      user,
      roles,
      clientInfo: clientInfo ?? {
        screenWidth: 0,
        screenHeight: 0,
        windowWidth: 0,
        windowHeight: 0,
        pixelRatio: 1,
        orientation: null,
      },
      connectionInfo: {
        ip: ip ?? socket.handshake.address,
        userAgent: socket.handshake.headers['user-agent'],
      },
      req: null,
      res: null,
    };

    const liveData = await runLiveMethod(method, args, context);

    const stopRevokedSubscription = () => {
      subscription.aborted = true;
      try {
        subscription.cleanup?.();
      } catch (error) {
        logError('[LiveQuery] Error cleaning up revoked subscription', {
          subscriptionId,
          error,
        });
      }
      // A replacement may now own the same subscription ID.
      if (subs.get(subscriptionId) === subscription) {
        subs.delete(subscriptionId);
        socket.emit('liveQueryError', { subscriptionId, error: ACCESS_REVOKED_ERROR });
      }
    };

    const fetchAndEmit = async () => {
      if (subscription.aborted) return;
      // The subscription can remain open after logout, expiry, or a role
      // change. Stop it before using the handler's captured auth context.
      //
      // This is the main protection for live queries, not a backup for closing
      // revoked connections: that finds them by the token they connected with,
      // and a client that signed in after connecting only has its current token
      // here. Don't remove it, or cache its result past a revocation.
      const current = await authenticate(authToken ?? null, { persistNewSession: false });
      if (!isAuthStillCurrent({ session, user, roles }, current)) {
        stopRevokedSubscription();
        return;
      }
      const data = sanitizeResult(await liveData.fetch());
      if (subscription.aborted) {
        return;
      }
      socket.emit('liveQueryData', {
        subscriptionId,
        data,
        typeMap: getResponseTypeMap(data),
      });
    };

    // Set to true to perform initial fetch at the beginning
    let isPendingPublish = true;
    let isFetching = false;

    const processPendingPublish = () => {
      if (subscription.aborted || !isPendingPublish || isFetching) {
        return;
      }
      isPendingPublish = false;
      isFetching = true;
      fetchAndEmit()
        .catch((err) => {
          if (subscription.aborted) {
            return;
          }
          logError('[LiveQuery] Error fetching data', {
            method,
            subscriptionId,
            error: err,
          });
          socket.emit('liveQueryError', {
            subscriptionId,
            error: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          isFetching = false;
          // Process the next pending publish if another publish was triggered while fetching
          processPendingPublish();
        });
    };

    const cleanup = liveData.watch({
      publish: () => {
        /*
          Use a pending flag to ensure concurrent publishes are processed sequentially
          (and run only once if there have been multiple publishes while the previous one was processing)
          Without sequential processing, we could end up sending an older fetch after a newer one
        */
        isPendingPublish = true;
        processPendingPublish();
      },
    });

    if (subscription.aborted) {
      // Unsubscribe/disconnect happened during watch setup - clean up immediately
      if (cleanup) {
        try {
          cleanup();
        } catch (err) {
          logError('[LiveQuery] Error cleaning up after disconnect during setup', {
            subscriptionId,
            error: err,
          });
        }
      }
      return;
    }

    subscription.cleanup = cleanup || null;

    // Process initial fetch
    processPendingPublish();
  } catch (error) {
    subs.delete(subscriptionId);
    logError('[LiveQuery] Error in method', { method, subscriptionId, error });
    socket.emit('liveQueryError', {
      subscriptionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function handleUnsubscribeLiveQuery(socket: Socket, payload: unknown) {
  const parsed = z
    .object({
      subscriptionId: z.string().min(1),
    })
    .safeParse(payload);
  if (!parsed.success) {
    console.warn(`[LiveQuery] Invalid unsubscribe payload: ${parsed.error.message}`);
    return;
  }
  const { subscriptionId } = parsed.data;

  const subs = socketSubscriptions.get(socket.id);
  if (!subs) return;

  const sub = subs.get(subscriptionId);
  if (sub) {
    if (sub.cleanup) {
      try {
        sub.cleanup();
      } catch (err) {
        logError('[LiveQuery] Error in cleanup', { subscriptionId, error: err });
      }
    } else {
      sub.aborted = true;
    }
    subs.delete(subscriptionId);
  }
}

export function handleLiveQueryDisconnect(socket: Socket) {
  const subs = socketSubscriptions.get(socket.id);
  if (subs) {
    // Clean up all subscriptions for this socket
    for (const [subscriptionId, sub] of subs.entries()) {
      // Also drops an update that was queued before the disconnect.
      sub.aborted = true;
      if (sub.cleanup) {
        try {
          sub.cleanup();
        } catch (err) {
          logError('[LiveQuery] Error in cleanup on disconnect', {
            socketId: socket.id,
            subscriptionId,
            error: err,
          });
        }
      }
    }
    socketSubscriptions.delete(socket.id);
  }
}
