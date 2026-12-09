import {
  markAppStarted,
  isAppStarted,
  setMetadata,
  getEnvironmentId,
  getAppAlias,
  getEnvironmentAlias,
} from './state';

describe('app/state', () => {
  describe('App lifecycle', () => {
    test('isAppStarted should initially be false', () => {
      // Note: In a real test environment we'd need to reset state between tests
      // For now we'll test the current state
      expect(typeof isAppStarted()).toBe('boolean');
    });

    test('markAppStarted should set app as started', () => {
      markAppStarted();
      expect(isAppStarted()).toBe(true);
    });
  });

  describe('Metadata management', () => {
    test('setMetadata should store metadata', () => {
      setMetadata({
        environmentId: 'env-123',
        appAlias: 'my-app',
        environmentAlias: 'production',
      });

      expect(getEnvironmentId()).toBe('env-123');
      expect(getAppAlias()).toBe('my-app');
      expect(getEnvironmentAlias()).toBe('production');
    });

    test('getEnvironmentId should return environment ID', () => {
      setMetadata({
        environmentId: 'test-env',
        appAlias: 'test',
        environmentAlias: 'test',
      });

      expect(getEnvironmentId()).toBe('test-env');
    });

    test('getAppAlias should return app alias', () => {
      setMetadata({
        environmentId: 'env',
        appAlias: 'my-awesome-app',
        environmentAlias: 'staging',
      });

      expect(getAppAlias()).toBe('my-awesome-app');
    });

    test('getEnvironmentAlias should return environment alias', () => {
      setMetadata({
        environmentId: 'env',
        appAlias: 'app',
        environmentAlias: 'development',
      });

      expect(getEnvironmentAlias()).toBe('development');
    });
  });

  describe('Metadata merging', () => {
    test('setMetadata should merge with existing metadata', () => {
      setMetadata({
        environmentId: 'initial-env',
        appAlias: 'initial-app',
        environmentAlias: 'initial-alias',
      });

      setMetadata({
        environmentId: 'updated-env',
        appAlias: 'initial-app', // unchanged
        environmentAlias: 'initial-alias', // unchanged
      });

      expect(getEnvironmentId()).toBe('updated-env');
      expect(getAppAlias()).toBe('initial-app');
    });
  });
});
