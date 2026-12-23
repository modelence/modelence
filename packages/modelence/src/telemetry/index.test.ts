import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const telemetry = await import('./index');

describe('telemetry/index', () => {
  const consoleDebug = vi.spyOn(console, 'debug').mockImplementation(() => {});
  const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {});
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.MODELENCE_LOG_LEVEL;
  });

  describe('redactSensitive', () => {
    test('redacts sensitive keys (substring, case-insensitive) and preserves others', () => {
      const input = {
        token: 'raw',
        Password: 'pw',
        linkNonce: 'n',
        verificationCode: 'c',
        apiSecret: 's',
        email: 'a@b.com',
        nested: { authToken: 't', label: 'keep' },
      };

      expect(telemetry.redactSensitive(input)).toEqual({
        token: '[redacted]',
        Password: '[redacted]',
        linkNonce: '[redacted]',
        verificationCode: '[redacted]',
        apiSecret: '[redacted]',
        email: 'a@b.com',
        nested: { authToken: '[redacted]', label: 'keep' },
      });
    });

    test('redacts inside arrays and passes through primitives', () => {
      expect(telemetry.redactSensitive([{ token: 'x' }, { ok: 1 }])).toEqual([
        { token: '[redacted]' },
        { ok: 1 },
      ]);
      expect(telemetry.redactSensitive('plain')).toBe('plain');
      expect(telemetry.redactSensitive(null)).toBe(null);
      expect(telemetry.redactSensitive(42)).toBe(42);
    });

    test('redacts circular objects and arrays without retaining the input graph', () => {
      const request: Record<string, unknown> = { token: 'raw', route: '/invoices' };
      const history: unknown[] = [request];
      request.history = history;
      history.push(history);

      const result = telemetry.redactSensitive(request);
      expect(result).toEqual({
        token: '[redacted]',
        route: '/invoices',
        history: ['[Circular]', '[Circular]'],
      });
      expect(JSON.stringify(result)).not.toContain('raw');
      expect(history[0]).toBe(request);
      expect(history[1]).toBe(history);
      expect(request.token).toBe('raw');
    });

    test('copies shared values each time they occur outside the current path', () => {
      const user = { name: 'Al', password: 'hidden' };
      const result = telemetry.redactSensitive({ from: user, to: [user] });
      const safe = { name: 'Al', password: '[redacted]' };
      expect(result).toEqual({ from: safe, to: [safe] });
    });

    test('does not read values it will redact', () => {
      const context = {
        id: 42,
        get authToken() {
          throw new Error('token unavailable');
        },
      };

      expect(telemetry.redactSensitive(context)).toEqual({ id: 42, authToken: '[redacted]' });
    });
  });

  afterEach(() => {
    consoleDebug.mockClear();
    consoleInfo.mockClear();
    consoleError.mockClear();
  });

  afterAll(() => {
    consoleDebug.mockRestore();
    consoleInfo.mockRestore();
    consoleError.mockRestore();
  });

  test('logDebug logs to console when log level is debug', () => {
    process.env.MODELENCE_LOG_LEVEL = 'debug';

    telemetry.logDebug('debug-msg', { foo: 'bar' });

    expect(consoleDebug).toHaveBeenCalledWith('debug-msg', { foo: 'bar' });
  });

  test('logDebug does not log to console when log level is not debug', () => {
    process.env.MODELENCE_LOG_LEVEL = 'info';

    telemetry.logDebug('debug-msg', { foo: 'bar' });

    expect(consoleDebug).not.toHaveBeenCalled();
  });

  test('logDebug does not log to console by default', () => {
    telemetry.logDebug('debug-msg', { foo: 'bar' });

    expect(consoleDebug).not.toHaveBeenCalled();
  });

  test('logInfo logs to console for debug and info levels', () => {
    process.env.MODELENCE_LOG_LEVEL = 'info';
    telemetry.logInfo('info-msg', { foo: 'bar' });
    expect(consoleInfo).toHaveBeenCalledWith('info-msg', { foo: 'bar' });

    consoleInfo.mockClear();
    process.env.MODELENCE_LOG_LEVEL = 'debug';
    telemetry.logInfo('info-msg', { foo: 'bar' });
    expect(consoleInfo).toHaveBeenCalledWith('info-msg', { foo: 'bar' });
  });

  test('logInfo logs to console by default', () => {
    telemetry.logInfo('info-msg', { foo: 'bar' });

    expect(consoleInfo).toHaveBeenCalledWith('info-msg', { foo: 'bar' });
  });

  test('logInfo does not log to console when log level is error', () => {
    process.env.MODELENCE_LOG_LEVEL = 'error';

    telemetry.logInfo('info-msg', { foo: 'bar' });

    expect(consoleInfo).not.toHaveBeenCalled();
  });

  test('logError logs to console for debug, info and error levels', () => {
    for (const level of ['debug', 'info', 'error']) {
      consoleError.mockClear();
      process.env.MODELENCE_LOG_LEVEL = level;

      telemetry.logError('error-msg', { foo: 'bar' });

      expect(consoleError).toHaveBeenCalledWith('error-msg', { foo: 'bar' });
    }
  });

  test('logError logs to console by default', () => {
    telemetry.logError('error-msg', { foo: 'bar' });

    expect(consoleError).toHaveBeenCalledWith('error-msg', { foo: 'bar' });
  });

  test('startTransaction returns handlers that record nothing', () => {
    const txn = telemetry.startTransaction('method', 'noop', { key: 'value' });

    expect(() => {
      txn.setContext({ key: 'value' });
      txn.end('success');
    }).not.toThrow();
  });

  test('captureError prints the error', () => {
    const error = new Error('boom');

    telemetry.captureError(error);

    expect(consoleError).toHaveBeenCalledWith(error);
  });

  test('captureError wraps a non-Error value', () => {
    telemetry.captureError('plain string');

    expect(consoleError).toHaveBeenCalledWith(expect.objectContaining({ message: 'plain string' }));
  });

  test('captureError does not throw on a value that cannot be stringified', () => {
    // String(Object.create(null)) throws: there is no toString or Symbol.toPrimitive.
    expect(() => telemetry.captureError(Object.create(null))).not.toThrow();
    expect(consoleError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Unknown error' })
    );
  });
});
