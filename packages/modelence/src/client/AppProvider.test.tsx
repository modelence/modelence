import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';

vi.doMock('./session', () => ({
  initSession: vi.fn(async () => undefined),
  isSessionInitialized: vi.fn(() => false),
  _isSetupRequired: vi.fn(() => false),
  _isReconciliationPending: vi.fn(() => false),
  reconcileSession: vi.fn(async () => undefined),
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
      vi.clearAllMocks();
      isSessionInitializedMock.mockReturnValue(false);
    });

    afterEach(() => {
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

    test('clears loading state on initSession failure and allows remount retry', async () => {
      const container = setupDom();
      const failure = new Error('network error');
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      initSessionMock.mockRejectedValueOnce(failure).mockResolvedValueOnce(undefined);

      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            <AppProvider loadingElement={<div>LOADING</div>}>
              <span>APP</span>
            </AppProvider>
          );
        });

        expect(initSessionMock).toHaveBeenCalledTimes(1);
        expect(consoleErrorSpy).toHaveBeenCalledWith(
          'Modelence: session initialization failed',
          failure
        );
        expect(container.textContent).toBe('APP');

        await act(async () => {
          root.unmount();
        });

        const retryRoot = createRoot(container);
        try {
          await act(async () => {
            retryRoot.render(
              <AppProvider loadingElement={<div>LOADING</div>}>
                <span>APP</span>
              </AppProvider>
            );
          });

          expect(initSessionMock).toHaveBeenCalledTimes(2);
          expect(container.textContent).toBe('APP');
        } finally {
          await act(async () => {
            retryRoot.unmount();
          });
        }
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });
  });
});
