import { describe, expect, it } from 'vitest';
import { planEnvPush, requireDeclaration } from './envPush';
import type { EnvDeclaration } from './appSpec';

const declarations: Record<string, EnvDeclaration> = {
  STRIPE_KEY: { type: 'secret' },
  VITE_URL: { scopes: ['build'] },
  DATABASE_URL: { type: 'resource', resource: 'main-db', output: 'url' },
};

describe('planEnvPush', () => {
  it('sends only names and values of declared variables', () => {
    const { changes } = planEnvPush({ STRIPE_KEY: 'sk', VITE_URL: 'u' }, declarations);
    expect(changes).toEqual([
      { key: 'STRIPE_KEY', value: 'sk' },
      { key: 'VITE_URL', value: 'u' },
    ]);
  });

  it('keeps undeclared variables local', () => {
    expect(planEnvPush({ DEBUG: '1' }, declarations)).toEqual({
      changes: [],
      skipped: [{ key: 'DEBUG', reason: 'not declared in modelence.config.json' }],
    });
  });

  it.each([
    ['PORT', '3000', 'set by the platform'],
    ['MODELENCE_SERVICE_TOKEN', 't', 'set by the platform'],
    ['DATABASE_URL', 'postgres://local', 'comes from the resource "main-db"'],
    ['STRIPE_KEY', '', 'empty'],
  ])('never sends %s=%s', (key, value, reason) => {
    expect(planEnvPush({ [key]: value }, declarations)).toEqual({
      changes: [],
      skipped: [{ key, reason }],
    });
  });

  it('does not take an inherited name for a declaration', () => {
    expect(planEnvPush({ constructor: 'x' }, declarations).changes).toEqual([]);
  });

  it('never puts a value in what it reports as skipped', () => {
    const { skipped } = planEnvPush({ DEBUG: 'hunter22', PORT: 'hunter33' }, declarations);
    expect(JSON.stringify(skipped)).not.toContain('hunter');
  });
});

describe('requireDeclaration', () => {
  it('returns the declaration of a declared name', () => {
    expect(requireDeclaration(declarations, 'STRIPE_KEY')).toEqual({ type: 'secret' });
  });

  it('refuses a name that is not declared', () => {
    expect(() => requireDeclaration(declarations, 'NEW')).toThrow(
      'Declare NEW in modelence.config.json first.'
    );
    expect(() => requireDeclaration(declarations, 'constructor')).toThrow('Declare constructor');
  });

  it('says there is no config rather than asking to declare the name', () => {
    expect(() => requireDeclaration(null, 'NEW')).toThrow(
      'There is no modelence.config.json here to say which variables the app uses.'
    );
  });

  it('refuses a name a resource supplies', () => {
    expect(() => requireDeclaration(declarations, 'DATABASE_URL')).toThrow('resource "main-db"');
  });
});
