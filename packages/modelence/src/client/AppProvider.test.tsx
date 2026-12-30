import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import { act, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';

type MockUser = { id: string; handle: string; roles: string[] } | null;

let mockUser: MockUser = null;
const mockUserListeners = new Set<() => void>();

function setMockUser(user: MockUser) {
  mockUser = user;
  for (const listener of mockUserListeners) {
    listener();
  }
}

vi.doMock('./session', () => ({
  initSession: vi.fn(async () => undefined),
  isSessionInitialized: vi.fn(() => false),
  _isSetupRequired: vi.fn(() => false),
  _isReconciliationPending: vi.fn(() => false),
  reconcileSession: vi.fn(async () => undefined),
  useSession: () => {
    const user = useSyncExternalStore(
      (listener) => {
        mockUserListeners.add(listener);
        return () => mockUserListeners.delete(listener);
      },
      () => mockUser,
      () => mockUser
    );
    return { user };
  },
}));

const sessionMod = await import('./session');
const { AppProvider } = await import('./AppProvider');

const initSessionMock = sessionMod.initSession as unknown as ReturnType<typeof vi.fn>;
const isSessionInitializedMock = sessionMod.isSessionInitialized as unknown as ReturnType<
  typeof vi.fn
>;

describe('client/AppProvider', () => {
  describe('AppProvider', () => {
    test('should export AppProvider component', () => {
      expect(AppProvider).toBeDefined();
      expect(typeof AppProvider).toBe('function');
    });

    test('should be a React component', () => {
      expect(AppProvider.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('initial loading state on the client', () => {
    const originalDocument = globalThis.document;
    const originalWindow = globalThis.window;
    let ssrMarker: { id: string } | null;

    beforeEach(() => {
      vi.clearAllMocks();
      ssrMarker = null;
      isSessionInitializedMock.mockReturnValue(false);

      globalThis.document = {
        getElementById: (id: string) =>
          id === '__MODELENCE_STATE__' && ssrMarker ? ssrMarker : null,
      } as unknown as Document;
      globalThis.window = {
        document: globalThis.document,
      } as unknown as Window & typeof globalThis;
    });

    afterEach(() => {
      globalThis.document = originalDocument;
      globalThis.window = originalWindow;
    });

    test('renders loadingElement on the client when no SSR marker and session not initialized', () => {
      const html = renderToString(
        <AppProvider loadingElement={<div>LOADING</div>}>
          <span>APP</span>
        </AppProvider>
      );
      expect(html).toContain('LOADING');
      expect(html).not.toContain('APP');
    });

    test('renders children (skips loading) when the SSR marker is present, even if session not initialized', () => {
      // Regression: a malformed SSR state payload leaves the marker in place
      // but `hydrateSession` is skipped. Without this fix, AppProvider would
      // show the loading shell over server-rendered content and cause a
      // hydration mismatch.
      ssrMarker = { id: '__MODELENCE_STATE__' };

      const html = renderToString(
        <AppProvider loadingElement={<div>LOADING</div>}>
          <span>APP</span>
        </AppProvider>
      );
      expect(html).toContain('APP');
      expect(html).not.toContain('LOADING');
    });

    test('renders children when the session is already initialized client-side', () => {
      isSessionInitializedMock.mockReturnValue(true);

      const html = renderToString(
        <AppProvider loadingElement={<div>LOADING</div>}>
          <span>APP</span>
        </AppProvider>
      );
      expect(html).toContain('APP');
      expect(html).not.toContain('LOADING');
    });
  });

  describe('client mount initialization recovery', () => {
    const GLOBALS = ['window', 'document', 'navigator', 'HTMLElement', 'Node'] as const;
    const savedGlobals = new Map(
      GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );

    beforeEach(() => {
      vi.useFakeTimers();
      vi.clearAllMocks();
      isSessionInitializedMock.mockReturnValue(false);
      setMockUser(null);
    });

    afterEach(() => {
      vi.useRealTimers();
      setMockUser(null);
      for (const [key, descriptor] of savedGlobals) {
        if (descriptor) {
          Object.defineProperty(globalThis, key, descriptor);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
      Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
    });

    function setupDom() {
      const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
        url: 'http://localhost/',
      });
      const values: Record<(typeof GLOBALS)[number], unknown> = {
        window: dom.window,
        document: dom.window.document,
        navigator: dom.window.navigator,
        HTMLElement: dom.window.HTMLElement,
        Node: dom.window.Node,
      };
      for (const key of GLOBALS) {
        Object.defineProperty(globalThis, key, {
          value: values[key],
          configurable: true,
          writable: true,
        });
      }
      Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
        value: true,
        configurable: true,
        writable: true,
      });
      return dom.window.document.getElementById('root')!;
    }

    function UserStatus() {
      const { user } = sessionMod.useSession();
      return <span>{user ? user.handle : 'signed-out'}</span>;
    }

    test('keeps loadingElement on initSession failure, retries with backoff, and renders user without remount', async () => {
      const container = setupDom();
      const failure = new Error('network error');
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      initSessionMock
        .mockRejectedValueOnce(failure)
        .mockRejectedValueOnce(failure)
        .mockImplementationOnce(async () => {
          setMockUser({ id: 'user-1', handle: 'ada', roles: [] });
          isSessionInitializedMock.mockReturnValue(true);
        });

      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            <AppProvider loadingElement={<div>LOADING</div>}>
              <UserStatus />
            </AppProvider>
          );
        });

        expect(initSessionMock).toHaveBeenCalledTimes(1);
        expect(consoleErrorSpy).toHaveBeenCalledWith(
          'Modelence: session initialization failed',
          failure
        );
        expect(container.textContent).toBe('LOADING');

        // First retry waits 1000ms
        await act(async () => {
          await vi.advanceTimersByTimeAsync(999);
        });
        expect(initSessionMock).toHaveBeenCalledTimes(1);
        expect(container.textContent).toBe('LOADING');

        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(initSessionMock).toHaveBeenCalledTimes(2);
        expect(container.textContent).toBe('LOADING');

        // Second retry backs off to 2000ms and succeeds without remounting
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1999);
        });
        expect(initSessionMock).toHaveBeenCalledTimes(2);
        expect(container.textContent).toBe('LOADING');

        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(initSessionMock).toHaveBeenCalledTimes(3);
        expect(container.textContent).toBe('ada');
      } finally {
        await act(async () => {
          root.unmount();
        });
        consoleErrorSpy.mockRestore();
      }
    });

    test('caps exponential backoff delay at 30 seconds across repeated failures', async () => {
      const container = setupDom();
      const failure = new Error('outage');
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      for (let i = 0; i < 7; i++) {
        initSessionMock.mockRejectedValueOnce(failure);
      }
      initSessionMock.mockImplementationOnce(async () => {
        setMockUser({ id: 'user-1', handle: 'ada', roles: [] });
        isSessionInitializedMock.mockReturnValue(true);
      });

      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            <AppProvider loadingElement={<div>LOADING</div>}>
              <UserStatus />
            </AppProvider>
          );
        });
        expect(initSessionMock).toHaveBeenCalledTimes(1);

        // Delays after attempts 0..6: 1s, 2s, 4s, 8s, 16s, 30s (capped), 30s (capped)
        for (const [index, delay] of [1000, 2000, 4000, 8000, 16000, 30000, 30000].entries()) {
          await act(async () => {
            await vi.advanceTimersByTimeAsync(delay - 1);
          });
          expect(initSessionMock).toHaveBeenCalledTimes(index + 1);

          await act(async () => {
            await vi.advanceTimersByTimeAsync(1);
          });
          expect(initSessionMock).toHaveBeenCalledTimes(index + 2);
        }

        expect(container.textContent).toBe('ada');
      } finally {
        await act(async () => {
          root.unmount();
        });
        consoleErrorSpy.mockRestore();
      }
    });

    test('stops scheduled retries when unmounted while waiting for backoff timer', async () => {
      const container = setupDom();
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      initSessionMock.mockRejectedValue(new Error('network error'));

      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            <AppProvider loadingElement={<div>LOADING</div>}>
              <UserStatus />
            </AppProvider>
          );
        });

        expect(initSessionMock).toHaveBeenCalledTimes(1);
        expect(container.textContent).toBe('LOADING');

        await act(async () => {
          root.unmount();
        });

        await act(async () => {
          await vi.advanceTimersByTimeAsync(600_000);
        });

        expect(initSessionMock).toHaveBeenCalledTimes(1);
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });

    test('does not schedule retry when unmounted while initSession is in flight', async () => {
      const container = setupDom();
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      let rejectInit!: (reason?: unknown) => void;
      initSessionMock.mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectInit = reject;
          })
      );

      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            <AppProvider loadingElement={<div>LOADING</div>}>
              <UserStatus />
            </AppProvider>
          );
        });

        expect(initSessionMock).toHaveBeenCalledTimes(1);

        await act(async () => {
          root.unmount();
        });

        await act(async () => {
          rejectInit(new Error('aborted'));
        });

        await act(async () => {
          await vi.advanceTimersByTimeAsync(600_000);
        });

        expect(initSessionMock).toHaveBeenCalledTimes(1);
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });
  });
});
