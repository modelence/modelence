import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';

type CallMethodFn = (typeof import('./method'))['callMethod'];
const mockCallMethod = vi.fn<CallMethodFn>();

vi.doMock('./method', () => ({
  callMethod: mockCallMethod,
}));

vi.doMock('../config/client', () => ({
  _setConfig: vi.fn(),
}));

vi.doMock('./localStorage', () => ({
  setLocalStorageSession: vi.fn(),
  getLocalStorageSession: vi.fn(() => null),
}));

vi.doMock('./clientConfig', () => ({
  getClientConfig: vi.fn(() => null),
}));

const { AppProvider } = await import('./AppProvider');
const { stopHeartbeatTimer, useSession } = await import('./session');

describe('client/AppProvider session recovery integration', () => {
  const GLOBALS = ['window', 'document', 'navigator', 'HTMLElement', 'Node'] as const;
  const savedGlobals = new Map(
    GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  );

  beforeEach(() => {
    vi.useFakeTimers();
    mockCallMethod.mockReset();
  });

  afterEach(() => {
    stopHeartbeatTimer();
    vi.useRealTimers();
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

  function AuthenticatedView() {
    const { user } = useSession();
    return <span>{user ? user.handle : 'signed-out'}</span>;
  }

  test('renders signed-in user after _system.session.init recovers without remounting', async () => {
    const container = setupDom();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    let initCalls = 0;
    mockCallMethod.mockImplementation(async (methodName) => {
      if (methodName === '_system.session.init') {
        initCalls += 1;
        if (initCalls === 1) {
          throw new Error('temporary outage');
        }
        return {
          configs: [],
          session: { authToken: 'token-123' },
          user: { id: 'user-1', handle: 'ada', roles: [] },
        } as never;
      }
      return undefined as never;
    });

    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <AppProvider loadingElement={<div>LOADING</div>}>
            <AuthenticatedView />
          </AppProvider>
        );
      });

      expect(initCalls).toBe(1);
      expect(container.textContent).toBe('LOADING');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(initCalls).toBe(2);
      expect(container.textContent).toBe('ada');
    } finally {
      await act(async () => {
        root.unmount();
      });
      consoleErrorSpy.mockRestore();
    }
  });
});
