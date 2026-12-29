import { describe, test, expect, vi, beforeEach } from 'vitest';
import { AuthError } from '../error';
import type { Context } from '../methods/types';

const mockRunMethod = vi.fn();
vi.doMock('../methods', () => ({ runMethod: mockRunMethod }));

const mockLogError = vi.fn();
vi.doMock('@/telemetry', () => ({ logError: mockLogError }));

const { callInProcessMethod } = await import('./callInProcess');

const context = {} as Context;

describe('ssr/callInProcess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('returns the result through the JSON round trip', async () => {
    mockRunMethod.mockResolvedValue({ items: [1, 2], skipped: undefined });

    await expect(callInProcessMethod('todo.getAll', {}, context)).resolves.toEqual({
      items: [1, 2],
    });
    expect(mockLogError).not.toHaveBeenCalled();
  });

  test('returns undefined when the method resolves to undefined', async () => {
    mockRunMethod.mockResolvedValue(undefined);

    await expect(callInProcessMethod('todo.noop', {}, context)).resolves.toBeUndefined();
    expect(mockLogError).not.toHaveBeenCalled();
  });

  test('returns undefined when JSON.stringify produces undefined (toJSON returning undefined)', async () => {
    mockRunMethod.mockResolvedValue({ toJSON: () => undefined });

    await expect(callInProcessMethod('todo.customJson', {}, context)).resolves.toBeUndefined();
    expect(mockLogError).not.toHaveBeenCalled();
  });

  test.each([null, false, 0, ''])('preserves falsy JSON primitive %p', async (value) => {
    mockRunMethod.mockResolvedValue(value);

    await expect(callInProcessMethod('todo.primitive', {}, context)).resolves.toBe(value);
    expect(mockLogError).not.toHaveBeenCalled();
  });

  // runMethod doesn't log and the SSR onError doesn't print, so nothing else would.
  test('logs a method that throws during a render, and rethrows it', async () => {
    const error = new Error('db down');
    mockRunMethod.mockRejectedValue(error);

    await expect(callInProcessMethod('todo.getAll', {}, context)).rejects.toBe(error);
    expect(mockLogError).toHaveBeenCalledWith('Error calling method during SSR:', {
      error,
      methodName: 'todo.getAll',
    });
  });

  test('does not log a 4xx ModelenceError, like the HTTP handler', async () => {
    const error = new AuthError('Not signed in');
    mockRunMethod.mockRejectedValue(error);

    await expect(callInProcessMethod('todo.getAll', {}, context)).rejects.toBe(error);
    expect(mockLogError).not.toHaveBeenCalled();
  });
});
