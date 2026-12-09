/*
  Reads a zod schema's structure for Store, whichever zod made it.

  Modelence's schema helpers build zod 4 schemas, but an app can hand a Store
  schemas from its own zod 3, so both versions' internals are read: zod 4
  keeps a schema's definition on `_zod.def` (`type: 'string'`), zod 3 on
  `_def` (`typeName: 'ZodString'`). Only Store's serializer and its defaults
  read schemas this way; nothing here parses a value.

  Wrappers that don't change what a document stores (catch, readonly, brand,
  a transform's input, a pipe's output) come back as `wrapper`, so callers see
  through them the same way for both versions.
*/

/** A zod 3 or zod 4 schema, as far as Store needs to know. */
export type ZodSchemaLike = object;

export type ZodNode =
  | { kind: 'string' | 'number' | 'boolean' | 'date' }
  | { kind: 'array'; element: ZodSchemaLike }
  | { kind: 'object'; shape: Record<string, ZodSchemaLike> }
  // Optional or nullable: the field may be missing.
  | { kind: 'optional'; inner: ZodSchemaLike }
  | { kind: 'default'; inner: ZodSchemaLike; getDefault: () => unknown }
  | { kind: 'enum'; values: readonly unknown[] }
  | { kind: 'union'; options: readonly ZodSchemaLike[] }
  | { kind: 'wrapper'; inner: ZodSchemaLike }
  // Anything else, by the name zod 3 gives its kind ('ZodRecord'), or a
  // described custom schema (z.instanceof(ObjectId).describe('Ref')) by its
  // description.
  | { kind: 'custom'; typeName: string };

type Zod3Def = Record<string, unknown> & { typeName?: string };
type Zod4Def = Record<string, unknown> & { type?: string };

const PRIMITIVES = new Set(['string', 'number', 'boolean', 'date']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a value is a zod 3 or zod 4 schema, as opposed to a plain nested definition. */
export function isZodSchema(value: unknown): value is ZodSchemaLike {
  return isRecord(value) && ('_zod' in value || '_def' in value);
}

export function readZodSchema(schema: ZodSchemaLike): ZodNode {
  const zod4 = (schema as { _zod?: { def?: Zod4Def } })._zod;
  if (zod4?.def) {
    return readZod4(schema, zod4.def);
  }
  return readZod3((schema as { _def: Zod3Def })._def);
}

function readZod4(schema: ZodSchemaLike, def: Zod4Def): ZodNode {
  const type = String(def.type);

  if (PRIMITIVES.has(type)) {
    return { kind: type as 'string' | 'number' | 'boolean' | 'date' };
  }
  switch (type) {
    case 'array':
      return { kind: 'array', element: def.element as ZodSchemaLike };
    case 'object':
      return { kind: 'object', shape: def.shape as Record<string, ZodSchemaLike> };
    case 'optional':
    case 'nullable':
      return { kind: 'optional', inner: def.innerType as ZodSchemaLike };
    case 'default':
    case 'prefault':
      // zod 4's defaultValue is a getter that returns a fresh value each read.
      return {
        kind: 'default',
        inner: def.innerType as ZodSchemaLike,
        getDefault: () => def.defaultValue,
      };
    case 'catch':
    case 'readonly':
    case 'nonoptional':
      return { kind: 'wrapper', inner: def.innerType as ZodSchemaLike };
    case 'pipe': {
      // A transform is a pipe into a 'transform' step: the input is stored.
      const out = def.out as ZodSchemaLike;
      const outType = (out as { _zod?: { def?: Zod4Def } })._zod?.def?.type;
      return { kind: 'wrapper', inner: outType === 'transform' ? (def.in as ZodSchemaLike) : out };
    }
    case 'enum':
      return { kind: 'enum', values: Object.values(def.entries as Record<string, unknown>) };
    case 'union':
      return { kind: 'union', options: def.options as ZodSchemaLike[] };
    case 'custom': {
      const description = (schema as { description?: unknown }).description;
      return {
        kind: 'custom',
        typeName: typeof description === 'string' ? description : 'ZodCustom',
      };
    }
    default:
      return { kind: 'custom', typeName: `Zod${type.charAt(0).toUpperCase()}${type.slice(1)}` };
  }
}

function readZod3(def: Zod3Def): ZodNode {
  const typeName = String(def.typeName);

  switch (typeName) {
    case 'ZodString':
      return { kind: 'string' };
    case 'ZodNumber':
      return { kind: 'number' };
    case 'ZodBoolean':
      return { kind: 'boolean' };
    case 'ZodDate':
      return { kind: 'date' };
    case 'ZodArray':
      return { kind: 'array', element: def.type as ZodSchemaLike };
    case 'ZodObject':
      return { kind: 'object', shape: (def.shape as () => Record<string, ZodSchemaLike>)() };
    case 'ZodOptional':
    case 'ZodNullable':
      return { kind: 'optional', inner: def.innerType as ZodSchemaLike };
    case 'ZodDefault':
      return {
        kind: 'default',
        inner: def.innerType as ZodSchemaLike,
        getDefault: def.defaultValue as () => unknown,
      };
    case 'ZodCatch':
    case 'ZodReadonly':
      return { kind: 'wrapper', inner: def.innerType as ZodSchemaLike };
    case 'ZodBranded':
      return { kind: 'wrapper', inner: def.type as ZodSchemaLike };
    case 'ZodPipeline':
      return { kind: 'wrapper', inner: def.out as ZodSchemaLike };
    case 'ZodEffects':
      // z.instanceof(ObjectId).describe('Ref') is an effect with a description;
      // a refine or transform without one stores its input schema.
      return typeof def.description === 'string'
        ? { kind: 'custom', typeName: def.description }
        : { kind: 'wrapper', inner: def.schema as ZodSchemaLike };
    case 'ZodEnum':
      return { kind: 'enum', values: def.values as readonly unknown[] };
    case 'ZodUnion':
      return { kind: 'union', options: def.options as ZodSchemaLike[] };
    default:
      return { kind: 'custom', typeName };
  }
}
