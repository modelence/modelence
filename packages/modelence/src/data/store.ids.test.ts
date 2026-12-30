import { describe, expect, test, vi } from 'vitest';
import { DBRef, ObjectId } from 'mongodb';

import { ModelenceError, ValidationError } from '../error';
import { Store } from './store';
import { schema } from './types';

const ID = '507f1f77bcf86cd799439011';

// Values a client can send as JSON in place of an id. `undefined` is an omitted argument.
const NON_ID_VALUES: [string, unknown][] = [
  ['an operator object', { $ne: null }],
  ['an empty object', {}],
  ['a filter on another field', { userId: 'victim' }],
  ['an $expr filter', { $expr: { $eq: ['$userId', 'victim'] } }],
  ['an extended JSON id', { $oid: ID }],
  ['an object imitating an ObjectId', { _bsontype: 'ObjectId', id: ID, toHexString: ID }],
  ['an array', [ID]],
  ['a number', 5],
  ['a boolean', true],
  ['null', null],
  ['undefined', undefined],
];

const NON_SELECTOR_VALUES = NON_ID_VALUES.filter(
  ([, value]) => typeof value !== 'object' || value === null || Array.isArray(value)
);

function createStore() {
  const store = new Store('todos', {
    schema: { title: schema.string(), userId: schema.string() },
    indexes: [],
  });
  const collection = {
    findOne: vi.fn().mockResolvedValue(null as never),
    updateOne: vi.fn().mockResolvedValue({ matchedCount: 1 } as never),
    deleteOne: vi.fn().mockResolvedValue({ deletedCount: 1 } as never),
    replaceOne: vi.fn().mockResolvedValue({ matchedCount: 1 } as never),
    findOneAndUpdate: vi.fn().mockResolvedValue({ value: null } as never),
    findOneAndDelete: vi.fn().mockResolvedValue(null as never),
    findOneAndReplace: vi.fn().mockResolvedValue(null as never),
    updateMany: vi.fn().mockResolvedValue({ matchedCount: 0 } as never),
    deleteMany: vi.fn().mockResolvedValue({ deletedCount: 0 } as never),
    find: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([] as never) }),
    countDocuments: vi.fn().mockResolvedValue(0 as never),
    distinct: vi.fn().mockResolvedValue([] as never),
    bulkWrite: vi.fn().mockResolvedValue({} as never),
  };
  (store as unknown as { collection: typeof collection }).collection = collection;
  return { store, collection };
}

type TestStore = ReturnType<typeof createStore>['store'];
type TestCollection = ReturnType<typeof createStore>['collection'];
type Call = (store: TestStore, value: never) => Promise<unknown>;
type MethodCase = [string, keyof TestCollection, Call];

const UPDATE = { $set: { title: 'new' } };
const REPLACEMENT = { title: 'new', userId: 'owner' };

const ID_ONLY_METHODS: MethodCase[] = [
  ['findById', 'findOne', (store, id) => store.findById(id)],
  ['requireById', 'findOne', (store, id) => store.requireById(id)],
  ['updateById', 'updateOne', (store, id) => store.updateById(id, UPDATE)],
  ['deleteById', 'deleteOne', (store, id) => store.deleteById(id)],
];

const SELECTOR_METHODS: MethodCase[] = [
  ['updateOne', 'updateOne', (store, value) => store.updateOne(value, UPDATE)],
  ['upsertOne', 'updateOne', (store, value) => store.upsertOne(value, UPDATE)],
  ['deleteOne', 'deleteOne', (store, value) => store.deleteOne(value)],
  ['replaceOne', 'replaceOne', (store, value) => store.replaceOne(value, REPLACEMENT as never)],
  ['findOneAndUpdate', 'findOneAndUpdate', (store, value) => store.findOneAndUpdate(value, UPDATE)],
  ['findOneAndUpsert', 'findOneAndUpdate', (store, value) => store.findOneAndUpsert(value, UPDATE)],
  ['findOneAndDelete', 'findOneAndDelete', (store, value) => store.findOneAndDelete(value)],
  [
    'findOneAndReplace',
    'findOneAndReplace',
    (store, value) => store.findOneAndReplace(value, REPLACEMENT as never),
  ],
];

// These take only a filter. The driver reads a missing filter as `{}`, so `deleteMany(undefined)`
// would delete every document.
const FILTER_ONLY_METHODS: MethodCase[] = [
  ['updateMany', 'updateMany', (store, value) => store.updateMany(value, UPDATE)],
  ['upsertMany', 'updateMany', (store, value) => store.upsertMany(value, UPDATE)],
  ['deleteMany', 'deleteMany', (store, value) => store.deleteMany(value)],
];

// These also take only a filter. The driver reads a missing filter as `{}`, so `findOne(undefined)`
// would return the first document and `fetch(undefined)` every document.
const QUERY_METHODS: MethodCase[] = [
  ['findOne', 'findOne', (store, value) => store.findOne(value)],
  ['requireOne', 'findOne', (store, value) => store.requireOne(value)],
  ['fetch', 'find', (store, value) => store.fetch(value)],
  ['countDocuments', 'countDocuments', (store, value) => store.countDocuments(value)],
];

function getFilter(collection: TestCollection, method: keyof TestCollection) {
  return collection[method].mock.calls[0]?.[0] as { _id?: unknown };
}

describe.each(ID_ONLY_METHODS)('Store.%s', (_name, collectionMethod, call) => {
  test.each(NON_ID_VALUES)('rejects %s', async (_label, value) => {
    const { store, collection } = createStore();

    await expect(call(store, value as never)).rejects.toThrow(ValidationError);
    expect(collection[collectionMethod]).not.toHaveBeenCalled();
  });

  test('does not repeat the rejected value in the error', async () => {
    const { store } = createStore();

    await expect(call(store, { secret: 'hunter2' } as never)).rejects.not.toThrow(/hunter2/);
  });

  test('rejects a string that is not a valid id', async () => {
    const { store, collection } = createStore();

    await expect(call(store, 'not-an-id' as never)).rejects.toThrow(ValidationError);
    expect(collection[collectionMethod]).not.toHaveBeenCalled();
  });
});

describe.each([...ID_ONLY_METHODS, ...SELECTOR_METHODS])(
  'Store.%s with an id',
  (_name, collectionMethod, call) => {
    // requireById throws because the mocked record doesn't exist; only the query matters here.
    const run = (store: TestStore, value: unknown) =>
      call(store, value as never).catch(() => undefined);

    test('converts a string', async () => {
      const { store, collection } = createStore();

      await run(store, ID);

      const { _id } = getFilter(collection, collectionMethod);
      expect(_id).toBeInstanceOf(ObjectId);
      expect(String(_id)).toBe(ID);
    });

    test('accepts an ObjectId', async () => {
      const { store, collection } = createStore();
      const id = new ObjectId(ID);

      await run(store, id);

      expect(getFilter(collection, collectionMethod)).toEqual({ _id: id });
    });

    test('accepts an ObjectId from another copy of bson', async () => {
      const { store, collection } = createStore();
      const foreignId = { _bsontype: 'ObjectId', toHexString: () => ID };

      await run(store, foreignId);

      expect(getFilter(collection, collectionMethod)._id).toBe(foreignId);
    });
  }
);

describe.each(SELECTOR_METHODS)('Store.%s', (_name, collectionMethod, call) => {
  test.each(NON_SELECTOR_VALUES)('rejects %s', async (_label, value) => {
    const { store, collection } = createStore();

    await expect(call(store, value as never)).rejects.toThrow(ValidationError);
    expect(collection[collectionMethod]).not.toHaveBeenCalled();
  });

  test('passes a filter through unchanged', async () => {
    const { store, collection } = createStore();
    const filter = { _id: new ObjectId(ID), userId: 'owner' };

    await call(store, filter as never);

    expect(getFilter(collection, collectionMethod)).toBe(filter);
  });
});

const NON_FILTER_VALUES: [string, unknown][] = [
  ...NON_SELECTOR_VALUES,
  ['an id string', ID],
  ['an ObjectId', new ObjectId(ID)],
  ['an ObjectId from another copy of bson', { _bsontype: 'ObjectId', toHexString: () => ID }],
];

describe.each([...FILTER_ONLY_METHODS, ...QUERY_METHODS])(
  'Store.%s',
  (_name, collectionMethod, call) => {
    // requireOne throws because the mocked record doesn't exist; only the query matters here.
    const run = (store: TestStore, value: unknown) =>
      call(store, value as never).catch(() => undefined);

    test.each(NON_FILTER_VALUES)('rejects %s', async (_label, value) => {
      const { store, collection } = createStore();

      await expect(call(store, value as never)).rejects.toThrow(ValidationError);
      expect(collection[collectionMethod]).not.toHaveBeenCalled();
    });

    test('passes a filter through unchanged', async () => {
      const { store, collection } = createStore();
      const filter = { userId: 'owner' };

      await run(store, filter);

      expect(getFilter(collection, collectionMethod)).toBe(filter);
    });

    test('passes an empty filter through, since a caller can mean every document', async () => {
      const { store, collection } = createStore();

      await run(store, {});

      expect(getFilter(collection, collectionMethod)).toEqual({});
    });
  }
);

// The driver leaves an undefined value out of the filter, which then matches more documents.
const UNDEFINED_VALUE_FILTERS: [string, unknown, string][] = [
  ['a field', { userId: undefined }, 'userId'],
  ['one of several fields', { title: 'a', userId: undefined }, 'userId'],
  ['a dotted field', { 'owner.id': undefined }, 'owner.id'],
  ['an operator', { userId: { $ne: undefined } }, 'userId.$ne'],
  ['an array operator', { userId: { $in: ['a', undefined] } }, 'userId.$in.1'],
  ['a logical condition', { $or: [{ title: 'a' }, { userId: undefined }] }, '$or.1.userId'],
  ['a nested logical condition', { $and: [{ $nor: [{ userId: undefined }] }] }, '$and.0.$nor.0'],
  ['an $elemMatch', { items: { $elemMatch: { id: undefined } } }, 'items.$elemMatch.id'],
  ['a Map', { owner: new Map([['id', undefined]]) }, 'owner.id'],
];

const BULK_FILTER_METHODS: MethodCase[] = (
  ['updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany'] as const
).map((operation) => [
  `bulkWrite ${operation}`,
  'bulkWrite',
  (store, filter) =>
    store.bulkWrite([
      { insertOne: { document: REPLACEMENT } },
      { [operation]: { filter, update: UPDATE, replacement: REPLACEMENT } },
    ] as never),
]);

describe.each([
  ...SELECTOR_METHODS,
  ...FILTER_ONLY_METHODS,
  ...QUERY_METHODS,
  ...BULK_FILTER_METHODS,
  ['distinct', 'distinct', (store, value) => store.distinct('title', value)] as MethodCase,
])('Store.%s with an undefined value in the filter', (_name, collectionMethod, call) => {
  test.each(UNDEFINED_VALUE_FILTERS)('rejects it in %s', async (_label, filter, path) => {
    const { store, collection } = createStore();

    const error = await call(store, filter as never).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    // A method would answer a ModelenceError such as ValidationError with a 4xx and not log it.
    expect(error).not.toBeInstanceOf(ModelenceError);
    expect((error as Error).message).toContain(path);
    expect(collection[collectionMethod]).not.toHaveBeenCalled();
  });

  test('accepts null, falsy, and BSON values', async () => {
    const { store, collection } = createStore();
    const filter = {
      userId: null,
      title: { $in: ['', /a/i] },
      count: 0,
      done: false,
      _id: new ObjectId(ID),
      createdAt: { $lt: new Date() },
      // Its unset `db` is an undefined property, which is not part of the filter.
      ref: new DBRef('users', new ObjectId(ID)),
      bytes: Buffer.from('a'),
    };

    await call(store, filter as never).catch(() => undefined);

    expect(collection[collectionMethod]).toHaveBeenCalledTimes(1);
  });
});

describe('Store.bulkWrite', () => {
  test('passes the operations through unchanged', async () => {
    const { store, collection } = createStore();
    const operations = [
      { insertOne: { document: { title: 'a', userId: undefined } } },
      { deleteMany: { filter: { userId: 'owner' } } },
    ];

    await store.bulkWrite(operations as never);

    expect(collection.bulkWrite).toHaveBeenCalledWith(operations);
  });

  test('rejects an operation without a filter', async () => {
    const { store, collection } = createStore();

    await expect(store.bulkWrite([{ deleteMany: {} }] as never)).rejects.toThrow(ValidationError);
    expect(collection.bulkWrite).not.toHaveBeenCalled();
  });
});

describe('Store.updateById and Store.deleteById', () => {
  test('forward the update and options and return the result', async () => {
    const { store, collection } = createStore();
    const options = { session: {} as never };

    await expect(store.updateById(ID, UPDATE, options)).resolves.toEqual({ matchedCount: 1 });
    await expect(store.deleteById(ID, options)).resolves.toEqual({ deletedCount: 1 });

    expect(collection.updateOne).toHaveBeenCalledWith(expect.anything(), UPDATE, options);
    expect(collection.deleteOne).toHaveBeenCalledWith(expect.anything(), options);
  });

  test('do not accept a filter in their types', () => {
    const { store } = createStore();
    const assertTypes = () => {
      // @ts-expect-error a filter is not an id
      void store.updateById({ userId: 'owner' }, UPDATE);
      // @ts-expect-error a filter is not an id
      void store.deleteById({ userId: 'owner' });
    };
    expect(assertTypes).toBeTypeOf('function');
  });
});
