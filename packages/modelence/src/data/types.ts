import { ObjectId } from 'mongodb';
import { z, ZodArray, ZodNumber } from 'zod';
import { Store } from './store';

type ObjectTypeDefinition = {
  [key: string]: SchemaTypeDefinition;
};

/*
  A schema from an app's own zod 3. It is described by shape rather than by
  zod 3's own types: the app's copy of zod 3 is a different package from any
  zod 3 types Modelence could import, and comparing the two class hierarchies
  is too deep for TypeScript.
*/
type Zod3TypeLike = {
  readonly _output: unknown;
  readonly _input: unknown;
  readonly _def: object;
  parse(data: unknown): unknown;
};

/*
  A field's zod schema. The schema helpers build zod 4 ones; an app may also
  use its own zod 3 (Store reads both, see zodIntrospection).
*/
type ZodTypeDefinition = z.ZodType | Zod3TypeLike;

type InferZodType<T> = T extends z.ZodType
  ? z.infer<T>
  : T extends Zod3TypeLike
    ? T['_output']
    : never;

/*
  A field is an optional key when its schema is a ZodOptional, in either
  version. A zod 4 one is told by `_zod.optout`, the marker zod 4's own object
  types read, so it works for any copy of zod 4: an app's may be a different
  version from Modelence's, and then isn't a z.ZodType here. A zod 3 one is
  told by its definition's typeName, a string enum member that the template
  literal turns into its value. z.any(), z.unknown() and .default() fields
  stay required, as zod 4 infers them.
*/
type IsOptionalZodType<T> = T extends { readonly _zod: { readonly optout: 'optional' } }
  ? true
  : T extends { readonly _zod: object }
    ? false
    : T extends { readonly _def: { readonly typeName: infer Name extends string } }
      ? `${Name}` extends 'ZodOptional'
        ? true
        : false
      : false;

type SingularSchemaTypeDefinition = ZodTypeDefinition | ObjectTypeDefinition;

type SchemaTypeDefinition = SingularSchemaTypeDefinition | Array<SingularSchemaTypeDefinition>;

export type ModelSchema = {
  [key: string]: SchemaTypeDefinition;
};

const schemaString: typeof z.string = z.string.bind(z);

const schemaNumber: typeof z.number = z.number.bind(z);

const schemaDate: typeof z.date = z.date.bind(z);

const schemaBoolean: typeof z.boolean = z.boolean.bind(z);

const schemaArray: typeof z.array = z.array.bind(z);

const schemaObject: typeof z.object = z.object.bind(z);

const schemaEnum: typeof z.enum = z.enum.bind(z);

export const schema = {
  string: schemaString,
  number: schemaNumber,
  date: schemaDate,
  boolean: schemaBoolean,
  array: schemaArray,
  object: schemaObject,
  enum: schemaEnum,
  embedding(): ZodArray<ZodNumber> {
    return z.array(z.number());
  },
  objectId(): z.ZodType<ObjectId> {
    return z.instanceof(ObjectId).describe('ObjectId');
  },
  userId(): z.ZodType<ObjectId> {
    return z.instanceof(ObjectId).describe('UserId');
  },
  ref<T extends ModelSchema>(
    _collection: string | Store<T, InferDocumentType<T>>
  ): z.ZodType<ObjectId> {
    return z.instanceof(ObjectId).describe('Ref');
  },
  union: z.union.bind(z),
  infer<T extends SchemaTypeDefinition>(_schema: T): InferDocumentType<T> {
    return {} as InferDocumentType<T>;
  },
} as const;

export type InferDocumentType<T extends SchemaTypeDefinition> = {
  [K in keyof T as IsOptionalZodType<T[K]> extends true
    ? K
    : never]?: T[K] extends ZodTypeDefinition ? InferZodType<T[K]> : never;
} & {
  [K in keyof T as IsOptionalZodType<T[K]> extends true ? never : K]: T[K] extends ZodTypeDefinition
    ? InferZodType<T[K]>
    : T[K] extends Array<infer ElementType extends SchemaTypeDefinition>
      ? Array<InferDocumentType<ElementType>>
      : T[K] extends ObjectTypeDefinition
        ? InferDocumentType<T[K]>
        : never;
};

export namespace schema {
  export type infer<T extends SchemaTypeDefinition> = InferDocumentType<T>;
}
