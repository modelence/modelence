import { useSyncExternalStore } from 'react';
import { create } from 'zustand';
import { z } from 'zod';
import { callMethod } from './method';
import { _setConfig } from '../config/client';
import { getLocalStorageSession, setLocalStorageSession } from './localStorage';
import { getClientConfig } from './clientConfig';
import { revalidateModelenceQueries } from './query';
import { time } from '../time';
import { Configs } from '../config/types';

type User = {
  id: string;
  handle: string;
  roles: string[];
  hasRole: (role: string) => boolean;
  requireRole: (role: string) => void;
  firstName?: string;
  lastName?: string;
  avatarUrl?: string;
};

type SessionStore = {
  user: User | null;
  setUser: (user: User | null) => void;
};

export const useSessionStore = create<SessionStore>((set) => ({
  user: null,
  setUser: (user) => set({ user }),
}));

let isInitialized = false;
let initPromise: Promise<void> | null = null;
// Set when SSR rendered anonymously but localStorage holds a token (no
// cookie yet). `reconcileSession()` then re-auths via the body and refreshes
// the cookie for subsequent SSR requests.
let pendingReconciliation = false;
const SESSION_HEARTBEAT_INTERVAL = time.seconds(30);
let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;

const userSchema = z.object({
  id: z.string(),
  handle: z.string(),
  roles: z.array(z.string()),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  avatarUrl: z.string().optional(),
});

function parseUser(user: unknown): User | null {
  if (!user) {
    return null;
  }

  const result = userSchema.safeParse(user);

  if (!result.success) {
    console.error('Session Error: Invalid user payload', result.error);
    return null;
  }

  const parsedData = result.data;

  return Object.freeze({
    ...parsedData,
    firstName: parsedData.firstName ?? undefined,
    lastName: parsedData.lastName ?? undefined,
    avatarUrl: parsedData.avatarUrl ?? undefined,
    hasRole: (role: string) => parsedData.roles.includes(role),
    requireRole: (role: string) => {
      if (!parsedData.roles.includes(role)) {
        throw new Error(`Access denied - role '${role}' required`);
      }
    },
  });
}

export type SessionInitPayload = {
  configs: Configs;
  session: (object & { authToken: string }) | null;
  user: object | null;
  /*
    Present (true) only when a development server has no backend at all —
    neither a Modelence Cloud connection nor a local database. AppProvider
    then shows setup instructions instead of the app. The server decides this;
    the client never consults its own build mode.
  */
  setupRequired?: boolean;
};

let setupRequired = false;

/** @internal */
export function _isSetupRequired(): boolean {
  return setupRequired;
}

/** Hydrate session state from the SSR payload, skipping the network round-trip. */
export function hydrateSession(payload: SessionInitPayload) {
  if (isInitialized) {
    return;
  }

  isInitialized = true;

  setupRequired = Boolean(payload.setupRequired);
  _setConfig(payload.configs);

  // An anonymous SSR session can be reconciled with a localStorage token
  // when the server hasn't seen the token (no cookie yet). A null session
  // means the server has no database and can't reconcile a stored token.
  const existingLocalSession = getLocalStorageSession() as { authToken?: string } | null;
  const existingToken = existingLocalSession?.authToken;
  const ssrSession = payload.session;

  if (ssrSession && existingToken && !payload.user && existingToken !== ssrSession.authToken) {
    pendingReconciliation = true;
    // First render must match the server (anonymous); reconcile swaps later.
    useSessionStore.getState().setUser(parseUser(payload.user));
    return;
  }

  setLocalStorageSession(payload.session);
  useSessionStore.getState().setUser(parseUser(payload.user));
}

/** Re-auth via the body token when SSR couldn't read it from a cookie. */
export async function reconcileSession() {
  if (!pendingReconciliation) {
    return;
  }
  pendingReconciliation = false;

  try {
    const { configs, session, user } = await callMethod<SessionInitPayload>('_system.session.init');
    _setConfig(configs);
    setLocalStorageSession(session);
    useSessionStore.getState().setUser(parseUser(user));
  } catch (error) {
    console.error('Modelence: session reconciliation failed', error);
  }
}

/** @internal */
export function _isReconciliationPending(): boolean {
  return pendingReconciliation;
}

function applySessionPayload(payload: SessionInitPayload) {
  const { configs, session, user } = payload;
  setupRequired = Boolean(payload.setupRequired);
  _setConfig(configs);

  const config = getClientConfig();
  if (config) {
    config.setAuthToken(session?.authToken ?? null);
  } else {
    setLocalStorageSession(session);
  }

  useSessionStore.getState().setUser(parseUser(user));
}

export async function initSession() {
  if (isInitialized) {
    return;
  }

  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    try {
      const payload = await callMethod<SessionInitPayload>('_system.session.init');
      applySessionPayload(payload);
      isInitialized = true;

      // Not awaited: AppProvider shows the loading element until initSession resolves.
      void loopSessionHeartbeat();
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}

/** Revalidate session on pageshow when restored from BFCache (`event.persisted === true`). */
export async function revalidateSessionOnPageShow() {
  if (heartbeatTimer !== null) {
    clearTimeout(heartbeatTimer);
    heartbeatTimer = null;
  }

  try {
    const payload = await callMethod<SessionInitPayload>('_system.session.init');
    applySessionPayload(payload);
    revalidateModelenceQueries();
  } catch (error) {
    console.error('Modelence: session revalidation failed on pageshow', error);
  } finally {
    void loopSessionHeartbeat();
  }
}

/** Idempotent, client-only. Auto-started by `initSession`; call explicitly after `hydrateSession`. */
export async function startSessionHeartbeat() {
  if (typeof window === 'undefined' || heartbeatTimer !== null) {
    return;
  }
  await loopSessionHeartbeat();
}

async function loopSessionHeartbeat() {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    await callMethod('_system.session.heartbeat', {}, { errorHandler: () => {} });
  } catch {
    // Silently ignore heartbeat errors - they're expected during HMR/reconnects
  }
  heartbeatTimer = setTimeout(loopSessionHeartbeat, SESSION_HEARTBEAT_INTERVAL);
}

export function setCurrentUser(user: unknown) {
  const enrichedUser = parseUser(user);
  useSessionStore.getState().setUser(enrichedUser);
  return enrichedUser;
}

export function isSessionInitialized() {
  return isInitialized;
}

export function getHeartbeatTimer() {
  return heartbeatTimer;
}

export function stopHeartbeatTimer() {
  if (heartbeatTimer) {
    clearTimeout(heartbeatTimer);
    heartbeatTimer = null;
  }
}

type SsrSessionResolver = () => User | null;

// Shared via globalThis: ssrLoadModule loads the user's entry in a separate
// module graph from the framework runtime.
const SSR_SESSION_RESOLVER_KEY = '__modelence_ssr_session_resolver__';

type GlobalWithSsrSessionResolver = typeof globalThis & {
  [SSR_SESSION_RESOLVER_KEY]?: SsrSessionResolver | null;
};

/** @internal SSR resolver reads from AsyncLocalStorage (per-request scoped). */
export function _setSsrSessionResolver(resolver: SsrSessionResolver | null) {
  (globalThis as GlobalWithSsrSessionResolver)[SSR_SESSION_RESOLVER_KEY] = resolver;
}

/** @internal */
export function _parseSessionUser(user: unknown): User | null {
  return parseUser(user);
}

/**
 * `useSession` is a hook that returns the current user, and in the future will also return other details about the current session.
 *
 * @example
 * ```ts
 * import { useSession } from 'modelence/client';
 *
 * function MyComponent() {
 *   const { user } = useSession();
 *   return <div>{user?.handle}</div>;
 * }
 * ```
 */
export function useSession() {
  const ssrSessionResolver = (globalThis as GlobalWithSsrSessionResolver)[SSR_SESSION_RESOLVER_KEY];
  if (typeof window === 'undefined' && ssrSessionResolver) {
    return { user: ssrSessionResolver() };
  }
  const user = useSyncExternalStore(useSessionStore.subscribe, getCurrentUser, getCurrentUser);
  return { user };
}

// zustand hydrates from its initial state (no user), but hydrateSession has
// already stored the ssr user, so hydration must read the current state
function getCurrentUser() {
  return useSessionStore.getState().user;
}
