import { describe, expect, test } from 'vitest';
import { z as z4 } from 'zod';
import { z as z3 } from 'zod/v3';
import { applyDefaultsToModelSchema } from './schemaDefaults';
import { schema as modelenceSchema } from './types';

/*
  Store.create fills missing fields from the schema's defaults. Modelence
  builds schemas with zod 4 and an app can hand a Store zod 3 ones, so every
  case runs against both. The zod 3 namespace is typed as zod 4's so one test
  body serves both; at runtime each builds its own kind.
*/
const zodVersions = [
  ['zod 3', z3 as unknown as typeof z4],
  ['zod 4', z4],
] as const;

describe.each(zodVersions)('data/schemaDefaults (%s)', (_label, z) => {
  test('fills a missing field from its default and keeps set fields', () => {
    const schema = { status: z.string().default('pending'), title: z.string() };

    expect(applyDefaultsToModelSchema(schema, { title: 'a' })).toEqual({
      title: 'a',
      status: 'pending',
    });
    expect(applyDefaultsToModelSchema(schema, { title: 'a', status: 'done' })).toEqual({
      title: 'a',
      status: 'done',
    });
  });

  test('takes a fresh value from a function default each time', () => {
    const schema = { tags: z.array(z.string()).default(() => []) };

    const first = applyDefaultsToModelSchema(schema, {});
    const second = applyDefaultsToModelSchema(schema, {});

    expect(first).toEqual({ tags: [] });
    expect(first.tags).not.toBe(second.tags);
  });

  test('finds a default under optional, nullable, catch and readonly', () => {
    const schema = {
      a: z.string().default('a').optional(),
      b: z.string().default('b').nullable(),
      c: z.string().default('c').catch('x'),
      d: z.array(z.string()).default(['d']).readonly(),
    };

    expect(applyDefaultsToModelSchema(schema, {})).toEqual({ a: 'a', b: 'b', c: 'c', d: ['d'] });
  });

  test('finds a default behind a transform', () => {
    const schema = {
      slug: z
        .string()
        .default('x')
        .transform((value) => value.toUpperCase()),
    };

    expect(applyDefaultsToModelSchema(schema, {})).toEqual({ slug: 'x' });
  });

  test('fills defaults inside objects, arrays of objects and plain nested objects', () => {
    const schema = {
      meta: z.object({ count: z.number().default(1), label: z.string() }),
      items: z.array(z.object({ done: z.boolean().default(false) })),
      plain: { retries: z.number().default(3) },
      list: [{ x: z.number().default(0) }],
    };

    expect(
      applyDefaultsToModelSchema(schema, {
        meta: { label: 'm' },
        items: [{}, { done: true }],
        plain: {},
        list: [{}, { x: 5 }],
      })
    ).toEqual({
      meta: { label: 'm', count: 1 },
      items: [{ done: false }, { done: true }],
      plain: { retries: 3 },
      list: [{ x: 0 }, { x: 5 }],
    });
  });

  test('fills defaults inside a defaulted object', () => {
    const schema = {
      // An empty default object, filled from its fields' own defaults.
      settings: z.object({ theme: z.string().default('dark') }).default({} as { theme: string }),
    };

    expect(applyDefaultsToModelSchema(schema, {})).toEqual({ settings: { theme: 'dark' } });
  });

  test('leaves a field without a default missing', () => {
    expect(applyDefaultsToModelSchema({ title: z.string().optional() }, {})).toEqual({});
  });
});

describe('data/schemaDefaults (mixed)', () => {
  test("fills defaults from Modelence's schema helpers and an app's zod 3 fields together", () => {
    const schema = {
      status: modelenceSchema.string().default('open'),
      count: z3.number().default(0),
      nested: { done: z3.boolean().default(false), at: modelenceSchema.date().optional() },
    };

    expect(applyDefaultsToModelSchema(schema, { nested: {} })).toEqual({
      status: 'open',
      count: 0,
      nested: { done: false },
    });
  });
});
