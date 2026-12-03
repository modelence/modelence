import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Handler } from './types';

const transactionEnd = vi.fn();
const mockRequireServer = vi.fn();
const mockStartTransaction = vi.fn();
const mockCaptureError = vi.fn();
const mockRequireAccess = vi.fn();

vi.doMock('../utils', () => ({
  requireServer: mockRequireServer,
}));

vi.doMock('@/telemetry', () => ({
  startTransaction: mockStartTransaction,
  captureError: mockCaptureError,
  redactSensitive: (v: unknown) => v,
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
    transactionEnd.mockClear();
    mockRequireServer.mockImplementation(() => undefined);
    mockStartTransaction.mockImplementation(() => ({
      end: transactionEnd,
      setContext: vi.fn(),
    }));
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
    expect(mockStartTransaction).toHaveBeenCalledWith(
      'method',
      'method:demo.getData',
      expect.objectContaining({ type: 'query' })
    );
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

  test('runMethod propagates errors and marks transaction', async () => {
    const { createQuery, runMethod } = await import('./index');
    const handler: Handler = async () => {
      throw new Error('fail');
    };
    const handlerSpy = vi.fn(handler);
    createQuery('demo.fail', handlerSpy as never);

    await expect(runMethod('demo.fail', {}, { roles: [] } as never)).rejects.toThrow('fail');
    expect(mockCaptureError).toHaveBeenCalledWith(expect.any(Error));
    expect(transactionEnd).toHaveBeenCalledWith('error');
  });

  test('runLiveMethod captures errors and marks transaction', async () => {
    const { createQuery, runLiveMethod } = await import('./index');
    const handler: Handler = async () => {
      throw new Error('live fail');
    };
    createQuery('demo.liveFail', handler as never);

    await expect(runLiveMethod('demo.liveFail', {}, { roles: [] } as never)).rejects.toThrow(
      'live fail'
    );
    expect(mockCaptureError).toHaveBeenCalledWith(expect.any(Error));
    expect(transactionEnd).toHaveBeenCalledWith('error');
  });
});
