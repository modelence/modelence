import { ModelSchema } from './types';
import { isZodSchema, readZodSchema, ZodSchemaLike } from './zodIntrospection';

export interface SerializedModelSchema {
  [key: string]:
    | SerializedSchema
    | (SerializedSchema | SerializedModelSchema)[]
    | SerializedModelSchema
    | 'v2';
}

type BaseSerializedSchema =
  | { type: 'string' }
  | { type: 'number' }
  | { type: 'boolean' }
  | { type: 'date' }
  | { type: 'array'; items: SerializedSchema }
  | { type: 'object'; items: Record<string, SerializedSchema> }
  | { type: 'enum'; items: readonly string[] }
  | { type: 'union'; items: SerializedSchema[] }
  | { type: 'custom'; typeName: string };

type SerializedSchema = BaseSerializedSchema | (BaseSerializedSchema & { optional: true });

/**
 * Serializes a zod 3 or zod 4 schema to a JSON-serializable format. `parents` are the
 * object schemas this one is nested in: a zod 4 object can contain itself through a
 * getter, and is written there as 'ZodLazy', like z.lazy().
 */
function serializeZodSchema(
  zodType: ZodSchemaLike,
  parents: readonly ZodSchemaLike[] = []
): SerializedSchema {
  const node = readZodSchema(zodType);

  switch (node.kind) {
    case 'string':
      return { type: 'string' };
    case 'number':
      return { type: 'number' };
    case 'boolean':
      return { type: 'boolean' };
    case 'date':
      return { type: 'date' };
    case 'array':
      return { type: 'array', items: serializeZodSchema(node.element, parents) };
    case 'object': {
      if (parents.includes(zodType)) {
        return { type: 'custom', typeName: 'ZodLazy' };
      }
      const serializedShape: Record<string, SerializedSchema> = {};
      for (const [key, value] of Object.entries(node.shape)) {
        serializedShape[key] = serializeZodSchema(value, [...parents, zodType]);
      }
      return { type: 'object', items: serializedShape };
    }
    case 'optional':
      return { ...serializeZodSchema(node.inner, parents), optional: true };
    case 'default':
      // Defaults are only applied by Store.create(); documents written via insertOne,
      // insertMany, upserts, or before the field existed may not have the field.
      return { ...serializeZodSchema(node.inner, parents), optional: true };
    case 'enum':
      return { type: 'enum', items: node.values.map(String) };
    case 'union':
      return {
        type: 'union',
        items: node.options.map((option) => serializeZodSchema(option, parents)),
      };
    case 'wrapper':
      return serializeZodSchema(node.inner, parents);
    case 'custom':
      // ObjectId, ref, userId and other kinds by name.
      return { type: 'custom', typeName: node.typeName };
  }
}

/**
 * Serializes a model schema to a JSON-serializable format
 */
export function serializeModelSchema(schema: ModelSchema): SerializedModelSchema {
  const serialized: SerializedModelSchema = {};

  for (const [key, value] of Object.entries(schema)) {
    if (Array.isArray(value)) {
      // Handle array of schema definitions
      serialized[key] = value.map((item) => {
        if (isZodSchema(item)) {
          return serializeZodSchema(item);
        }
        return serializeModelSchema(item as ModelSchema);
      });
    } else if (isZodSchema(value)) {
      serialized[key] = serializeZodSchema(value);
    } else {
      // It's a nested object definition
      serialized[key] = serializeModelSchema(value as ModelSchema);
    }
  }

  return serialized;
}
