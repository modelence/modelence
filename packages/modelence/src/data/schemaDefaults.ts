import { Document } from 'mongodb';
import { isZodSchema, readZodSchema, ZodNode, ZodSchemaLike } from './zodIntrospection';

const isDocumentRecord = (value: unknown): value is Document =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// The schema a wrapper (optional, nullable, a default, catch, readonly, ...)
// stores its value as, or undefined when the node wraps nothing.
const getInnerSchema = (node: ZodNode): ZodSchemaLike | undefined => {
  if (node.kind === 'optional' || node.kind === 'default' || node.kind === 'wrapper') {
    return node.inner;
  }
  return undefined;
};

const getZodDefaultValue = (zodType: ZodSchemaLike): { hasDefault: boolean; value?: unknown } => {
  const node = readZodSchema(zodType);

  if (node.kind === 'default') {
    return { hasDefault: true, value: node.getDefault() };
  }

  const inner = getInnerSchema(node);
  if (inner) {
    return getZodDefaultValue(inner);
  }

  return { hasDefault: false };
};

const applyDefaultsToZodValue = (zodType: ZodSchemaLike, value: unknown): unknown => {
  const node = readZodSchema(zodType);

  if (node.kind === 'object' && isDocumentRecord(value)) {
    return applyDefaultsToModelSchema(node.shape, value);
  }

  if (node.kind === 'array' && Array.isArray(value)) {
    return value.map((item) => applyDefaultsToZodValue(node.element, item));
  }

  const inner = getInnerSchema(node);
  if (inner) {
    return applyDefaultsToZodValue(inner, value);
  }

  return value;
};

const applyDefaultsToSchemaDefinition = (schemaDefinition: unknown, value: unknown): unknown => {
  if (isZodSchema(schemaDefinition)) {
    return applyDefaultsToZodValue(schemaDefinition, value);
  }

  if (Array.isArray(schemaDefinition) && Array.isArray(value)) {
    if (schemaDefinition.length === 1) {
      return value.map((item) => applyDefaultsToSchemaDefinition(schemaDefinition[0], item));
    }

    return value.map((item, index) =>
      applyDefaultsToSchemaDefinition(schemaDefinition[index], item)
    );
  }

  if (isDocumentRecord(schemaDefinition) && isDocumentRecord(value)) {
    return applyDefaultsToModelSchema(schemaDefinition, value);
  }

  return value;
};

export const applyDefaultsToModelSchema = (
  schema: Record<string, unknown>,
  document: Document
): Document => {
  const result: Document = { ...document };

  for (const [key, schemaDefinition] of Object.entries(schema)) {
    const currentValue = result[key];

    if (currentValue === undefined) {
      if (isZodSchema(schemaDefinition)) {
        const defaultValue = getZodDefaultValue(schemaDefinition);
        if (defaultValue.hasDefault) {
          result[key] = applyDefaultsToSchemaDefinition(schemaDefinition, defaultValue.value);
        }
      }
      continue;
    }

    result[key] = applyDefaultsToSchemaDefinition(schemaDefinition, currentValue);
  }

  return result;
};
