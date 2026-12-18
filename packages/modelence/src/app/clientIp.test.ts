import type { Application, Request } from 'express';
import type { IncomingMessage } from 'http';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  configureTrustedProxies,
  createClientIpResolver,
  getClientIp,
  isTrustedProxyPeer,
} from './clientIp';
import { setSecurityConfig } from './securityConfig';

describe('app/clientIp', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    delete process.env.MODELENCE_TRUSTED_PROXIES;
    process.env.NODE_ENV = 'test';
    setSecurityConfig({
      trustedProxies: undefined,
      clientIpHeader: undefined,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    setSecurityConfig({
      trustedProxies: undefined,
      clientIpHeader: undefined,
    });
  });

  function createMockApp() {
    const settings = new Map<string, unknown>();
    return {
      app: {
        set: vi.fn((key: string, value: unknown) => {
          settings.set(key, value);
        }),
        get: (key: string) => settings.get(key),
      } as unknown as Application,
      settings,
    };
  }

  describe('configureTrustedProxies', () => {
    test('does not warn in production when clientIpHeader and trustedProxies are both unset', () => {
      process.env.NODE_ENV = 'production';
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { app } = createMockApp();

      configureTrustedProxies(app);

      expect(app.set).toHaveBeenCalledWith('trust proxy', ['loopback', 'linklocal', 'uniquelocal']);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    test('does not warn in production when MODELENCE_TRUSTED_PROXIES is blank and clientIpHeader is unset', () => {
      process.env.NODE_ENV = 'production';
      process.env.MODELENCE_TRUSTED_PROXIES = '   ';
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { app } = createMockApp();

      configureTrustedProxies(app);

      expect(app.set).toHaveBeenCalledWith('trust proxy', ['loopback', 'linklocal', 'uniquelocal']);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    test('does not warn outside production when clientIpHeader and trustedProxies are both unset', () => {
      process.env.NODE_ENV = 'development';
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { app } = createMockApp();

      configureTrustedProxies(app);

      expect(app.set).toHaveBeenCalledWith('trust proxy', ['loopback', 'linklocal', 'uniquelocal']);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    test('does not warn outside production when clientIpHeader is blank and trustedProxies is unset', () => {
      process.env.NODE_ENV = 'development';
      setSecurityConfig({ clientIpHeader: '   ' });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { app } = createMockApp();

      configureTrustedProxies(app);

      expect(warnSpy).not.toHaveBeenCalled();
    });

    test('warns when clientIpHeader is set without trustedProxies or MODELENCE_TRUSTED_PROXIES', () => {
      process.env.NODE_ENV = 'development';
      setSecurityConfig({ clientIpHeader: 'cf-connecting-ip' });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { app } = createMockApp();

      configureTrustedProxies(app);

      expect(app.set).toHaveBeenCalledWith('trust proxy', ['loopback', 'linklocal', 'uniquelocal']);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const warning = warnSpy.mock.calls[0][0] as string;
      expect(warning).toContain('clientIpHeader');
      expect(warning).toContain('cf-connecting-ip');
      expect(warning).toContain('security.trustedProxies');
      expect(warning).toContain('MODELENCE_TRUSTED_PROXIES');
      expect(warning).toContain('CIDR');
      expect(warning).toContain('security.trustedProxies: []');
      expect(warning).toMatch(/no proxy or load balancer/i);
      expect(warning).toMatch(/rate-limit bucket/i);
    });

    test('emits a single warning in production when clientIpHeader is set without trustedProxies', () => {
      process.env.NODE_ENV = 'production';
      setSecurityConfig({ clientIpHeader: 'cf-connecting-ip' });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { app } = createMockApp();

      configureTrustedProxies(app);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain('cf-connecting-ip');
    });

    test('does not warn in production when security.trustedProxies is configured alongside clientIpHeader', () => {
      process.env.NODE_ENV = 'production';
      setSecurityConfig({
        trustedProxies: ['loopback', '10.0.0.0/8'],
        clientIpHeader: 'cf-connecting-ip',
      });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { app } = createMockApp();

      configureTrustedProxies(app);

      expect(app.set).toHaveBeenCalledWith('trust proxy', ['loopback', '10.0.0.0/8']);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    test('does not warn in production when MODELENCE_TRUSTED_PROXIES is configured alongside clientIpHeader', () => {
      process.env.NODE_ENV = 'production';
      process.env.MODELENCE_TRUSTED_PROXIES = 'loopback, 10.0.0.0/8';
      setSecurityConfig({ clientIpHeader: 'cf-connecting-ip' });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { app } = createMockApp();

      configureTrustedProxies(app);

      expect(app.set).toHaveBeenCalledWith('trust proxy', ['loopback', '10.0.0.0/8']);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    test('trusts the proxies of security.trustedProxies as well as MODELENCE_TRUSTED_PROXIES', () => {
      process.env.MODELENCE_TRUSTED_PROXIES = 'loopback, 10.0.0.0/8';
      setSecurityConfig({ trustedProxies: ['203.0.113.50', 'loopback'] });
      const { app } = createMockApp();

      configureTrustedProxies(app);

      expect(app.set).toHaveBeenCalledWith('trust proxy', [
        'loopback',
        '10.0.0.0/8',
        '203.0.113.50',
      ]);
    });

    test('reads a comma-separated security.trustedProxies alongside MODELENCE_TRUSTED_PROXIES', () => {
      process.env.MODELENCE_TRUSTED_PROXIES = '10.0.0.0/8';
      setSecurityConfig({ trustedProxies: 'loopback, 203.0.113.50' });
      const { app } = createMockApp();

      configureTrustedProxies(app);

      expect(app.set).toHaveBeenCalledWith('trust proxy', [
        '10.0.0.0/8',
        'loopback',
        '203.0.113.50',
      ]);
    });

    test('passes a comma-separated security.trustedProxies to Express as a list', () => {
      setSecurityConfig({ trustedProxies: 'loopback, 203.0.113.50' });
      const { app } = createMockApp();

      configureTrustedProxies(app);

      expect(app.set).toHaveBeenCalledWith('trust proxy', ['loopback', '203.0.113.50']);
    });

    test('trusts no proxy when security.trustedProxies is a blank string', () => {
      setSecurityConfig({ trustedProxies: '  ' });
      const { app } = createMockApp();

      configureTrustedProxies(app);

      expect(app.set).toHaveBeenCalledWith('trust proxy', []);
    });

    test('trusts only MODELENCE_TRUSTED_PROXIES when security.trustedProxies is explicitly empty', () => {
      process.env.MODELENCE_TRUSTED_PROXIES = '10.0.0.0/8';
      setSecurityConfig({ trustedProxies: [] });
      const { app } = createMockApp();

      configureTrustedProxies(app);

      expect(app.set).toHaveBeenCalledWith('trust proxy', ['10.0.0.0/8']);
    });

    test('does not warn in production when trustedProxies is explicitly empty', () => {
      process.env.NODE_ENV = 'production';
      setSecurityConfig({ trustedProxies: [] });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { app } = createMockApp();

      configureTrustedProxies(app);

      expect(app.set).toHaveBeenCalledWith('trust proxy', []);
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe('client IP resolution with trustedProxies', () => {
    test('ignores forged forwarding headers and clientIpHeader from untrusted peers when trustedProxies is configured', () => {
      setSecurityConfig({
        trustedProxies: ['loopback'],
        clientIpHeader: 'cf-connecting-ip',
      });

      const resolveIp = createClientIpResolver();
      const untrustedReq = {
        headers: {
          'x-forwarded-for': '203.0.113.50',
          'cf-connecting-ip': '203.0.113.99',
        },
        socket: { remoteAddress: '198.51.100.42' },
      } as unknown as IncomingMessage;

      expect(resolveIp(untrustedReq)).toBe('198.51.100.42');

      const trustedReq = {
        headers: {
          'cf-connecting-ip': '198.51.100.7',
        },
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as IncomingMessage;

      expect(resolveIp(trustedReq)).toBe('198.51.100.7');
    });

    test("walks past the app's own proxy behind the platform's", () => {
      process.env.MODELENCE_TRUSTED_PROXIES = 'loopback,10.0.0.0/8';
      setSecurityConfig({ trustedProxies: ['203.0.113.50'] });

      const resolveIp = createClientIpResolver();
      const req = {
        headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.7, 203.0.113.50' },
        socket: { remoteAddress: '10.2.0.8' },
      } as unknown as IncomingMessage;

      expect(resolveIp(req)).toBe('198.51.100.7');
    });

    test('trusts each entry of a comma-separated security.trustedProxies', () => {
      setSecurityConfig({ trustedProxies: 'loopback, 203.0.113.50' });

      const resolveIp = createClientIpResolver();
      const req = {
        headers: { 'x-forwarded-for': '198.51.100.7, 203.0.113.50' },
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as IncomingMessage;

      expect(resolveIp(req)).toBe('198.51.100.7');
    });

    test('trusts no proxy in the resolver when security.trustedProxies is a blank string', () => {
      setSecurityConfig({ trustedProxies: '  ' });

      const resolveIp = createClientIpResolver();
      const req = {
        headers: { 'x-forwarded-for': '198.51.100.7' },
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as IncomingMessage;

      expect(resolveIp(req)).toBe('127.0.0.1');
    });

    test('treats direct callers as untrusted in isTrustedProxyPeer and getClientIp when trust proxy is false', () => {
      setSecurityConfig({
        trustedProxies: [],
        clientIpHeader: 'cf-connecting-ip',
      });

      const req = {
        headers: {
          'cf-connecting-ip': '203.0.113.99',
        },
        ip: '198.51.100.42',
        socket: { remoteAddress: '198.51.100.42' },
        app: {
          get: (key: string) => (key === 'trust proxy' ? false : undefined),
        },
      } as unknown as Request;

      expect(isTrustedProxyPeer(req)).toBe(false);
      expect(getClientIp(req)).toBe('198.51.100.42');
    });

    test('trusts private-network proxies by default and ignores forwarding headers from public callers', () => {
      setSecurityConfig({
        trustedProxies: undefined,
        clientIpHeader: 'cf-connecting-ip',
      });

      const resolveIp = createClientIpResolver();

      const publicCaller = {
        headers: {
          'x-forwarded-for': '203.0.113.50',
          'cf-connecting-ip': '203.0.113.99',
        },
        socket: { remoteAddress: '198.51.100.42' },
      } as unknown as IncomingMessage;
      expect(resolveIp(publicCaller)).toBe('198.51.100.42');

      const privateProxy = {
        headers: {
          'x-forwarded-for': '203.0.113.50, 198.51.100.7, 10.0.0.2',
        },
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as IncomingMessage;
      expect(resolveIp(privateProxy)).toBe('198.51.100.7');
    });
  });
});
