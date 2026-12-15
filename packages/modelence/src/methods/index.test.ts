import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Handler } from './types';

const mockRequireServer = vi.fn();
const mockCaptureError = vi.fn();
const mockRequireAccess = vi.fn();

vi.doMock('../utils', () => ({
  requireServer: mockRequireServer,
}));

vi.doMock('@/telemetry', () => ({
  captureError: mockCaptureError,
}));

vi.doMock('../auth/role', () => ({
  requireAccess: mockRequireAccess,
  getUnauthenticatedRoles: vi.fn(),
  hasAccess: vi.fn(),
  hasPermission: vi.fn(),
  getDefaultAuthenticatedRoles: vi.fn(),
  initRoles: vi.fn(),
}));

describe('methods/index', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mockRequireServer.mockImplementation(() => undefined);
    mockRequireAccess.mockImplementation(() => undefined);
  });

  test('registers and runs a query', async () => {
    const { createQuery, runMethod } = await import('./index');
    const handler: Handler<string> = async () => 'ok';
    const handlerSpy = vi.fn(handler);

    createQuery('demo.getData', handlerSpy as never);
    const response = await runMethod('demo.getData', { id: 1 }, { roles: [] } as never);

    expect(mockRequireServer).toHaveBeenCalled();
    expect(handlerSpy).toHaveBeenCalledWith({ id: 1 }, expect.any(Object));
    expect(response).toBe('ok');
  });

  test('prevents duplicate method registrations', async () => {
    const { createMutation } = await import('./index');
    const handler: Handler<void> = async () => undefined;
    const handlerSpy = vi.fn(handler);
    createMutation('demo.update', handlerSpy as never);

    expect(() => createMutation('demo.update', handlerSpy as never)).toThrow(
      "Method with name 'demo.update' is already defined."
    );
  });

  test('allows method names that match Object.prototype members', async () => {
    const { createQuery, runMethod } = await import('./index');
    const handler = vi.fn(async () => 'ok');

    expect(() => createQuery('constructor', handler as never)).not.toThrow();
    await expect(runMethod('constructor', {}, { roles: [] } as never)).resolves.toBe('ok');
  });

  test('reports an undefined method for names that match Object.prototype members', async () => {
    const { runMethod } = await import('./index');

    await expect(runMethod('toString', {}, { roles: [] } as never)).rejects.toThrow(
      "Method with name 'toString' is not defined."
    );
  });

  test('validateMethodName rejects reserved prefix', async () => {
    const { createQuery } = await import('./index');
    const handler: Handler = async () => undefined;
    expect(() => createQuery('_system.test', handler as never)).toThrow(
      "Method name cannot start with a reserved prefix: '_system.' (_system.test)"
    );
  });

  test('system methods require reserved prefix', async () => {
    const { _createSystemMutation } = await import('./index');
    const dummyHandler: Handler = async () => undefined;
    expect(() => _createSystemMutation('demo.test', dummyHandler as never)).toThrow(
      "System method name must start with a prefix: '_system.' (demo.test)"
    );
  });

  test('runMethod propagates errors without printing them', async () => {
    const { createQuery, runMethod } = await import('./index');
    const handler: Handler = async () => {
      throw new Error('fail');
    };
    const handlerSpy = vi.fn(handler);
    createQuery('demo.fail', handlerSpy as never);

    await expect(runMethod('demo.fail', {}, { roles: [] } as never)).rejects.toThrow('fail');
    expect(mockCaptureError).not.toHaveBeenCalled();
  });

  test('runLiveMethod propagates errors without printing them', async () => {
    const { createQuery, runLiveMethod } = await import('./index');
    const handler: Handler = async () => {
      throw new Error('live fail');
    };
    createQuery('demo.liveFail', handler as never);

    await expect(runLiveMethod('demo.liveFail', {}, { roles: [] } as never)).rejects.toThrow(
      'live fail'
    );
    expect(mockCaptureError).not.toHaveBeenCalled();
  });

  describe('getCurrentMethodName', () => {
    test('is the running query or mutation, across awaits', async () => {
      const { createQuery, createMutation, runMethod } = await import('./index');
      const { getCurrentMethodName } = await import('./currentMethod');
      const seen: (string | null)[] = [];
      const record = async () => {
        await Promise.resolve();
        seen.push(getCurrentMethodName());
      };
      createQuery('demo.read', record as never);
      createMutation('demo.write', record as never);

      await runMethod('demo.read', {}, { roles: [] } as never);
      await runMethod('demo.write', {}, { roles: [] } as never);

      expect(seen).toEqual(['demo.read', 'demo.write']);
    });

    test('is the live query whose handler runs', async () => {
      const { createQuery, runLiveMethod } = await import('./index');
      const { getCurrentMethodName } = await import('./currentMethod');
      const { LiveData } = await import('../live-query');
      let seen: string | null = null;
      createQuery('demo.live', (async () => {
        seen = getCurrentMethodName();
        return new LiveData({ fetch: () => [], watch: () => () => undefined });
      }) as never);

      await runLiveMethod('demo.live', {}, { roles: [] } as never);

      expect(seen).toBe('demo.live');
    });

    test('is the inner method while it runs, then the outer one again', async () => {
      const { createQuery, runMethod } = await import('./index');
      const { getCurrentMethodName } = await import('./currentMethod');
      const seen: (string | null)[] = [];
      createQuery('demo.inner', (async () => {
        seen.push(getCurrentMethodName());
      }) as never);
      createQuery('demo.outer', (async () => {
        await runMethod('demo.inner', {}, { roles: [] } as never);
        seen.push(getCurrentMethodName());
      }) as never);

      await runMethod('demo.outer', {}, { roles: [] } as never);

      expect(seen).toEqual(['demo.inner', 'demo.outer']);
    });

    test('is null outside a method, and after one returns', async () => {
      const { createQuery, runMethod } = await import('./index');
      const { getCurrentMethodName } = await import('./currentMethod');
      createQuery('demo.done', (async () => 'ok') as never);

      expect(getCurrentMethodName()).toBeNull();
      await runMethod('demo.done', {}, { roles: [] } as never);
      expect(getCurrentMethodName()).toBeNull();
    });
  });
});
