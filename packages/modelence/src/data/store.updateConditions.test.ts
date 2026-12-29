import { describe, expect, test, vi } from 'vitest';

import { ModelenceError } from '../error';
import { Store } from './store';
import { schema } from './types';

function createStore() {
  const store = new Store('orders', {
    schema: {
      title: schema.string().optional(),
      tags: schema.array(schema.string()),
      items: schema.array(schema.object({ id: schema.string(), done: schema.boolean() })),
    },
    indexes: [],
  });
  const collection = {
    updateOne: vi.fn().mockResolvedValue({ matchedCount: 1 } as never),
    updateMany: vi.fn().mockResolvedValue({ matchedCount: 1 } as never),
    findOneAndUpdate: vi.fn().mockResolvedValue({ value: null } as never),
    bulkWrite: vi.fn().mockResolvedValue({} as never),
  };
  (store as unknown as { collection: typeof collection }).collection = collection;
  return { store, collection };
}

type TestStore = ReturnType<typeof createStore>['store'];
type TestCollection = ReturnType<typeof createStore>['collection'];
type Call = (store: TestStore, update: never, options?: never) => Promise<unknown>;

const FILTER = { title: 'a' };
const ID = '507f1f77bcf86cd799439011';

const METHODS: [string, keyof TestCollection, Call][] = [
  ['updateOne', 'updateOne', (store, ...args) => store.updateOne(FILTER, ...args)],
  ['updateById', 'updateOne', (store, ...args) => store.updateById(ID, ...args)],
  ['upsertOne', 'updateOne', (store, ...args) => store.upsertOne(FILTER, ...args)],
  ['updateMany', 'updateMany', (store, ...args) => store.updateMany(FILTER, ...args)],
  ['upsertMany', 'updateMany', (store, ...args) => store.upsertMany(FILTER, ...args)],
  [
    'findOneAndUpdate',
    'findOneAndUpdate',
    (store, ...args) => store.findOneAndUpdate(FILTER, ...args),
  ],
  [
    'findOneAndUpsert',
    'findOneAndUpdate',
    (store, ...args) => store.findOneAndUpsert(FILTER, ...args),
  ],
  ...(['updateOne', 'updateMany'] as const).map((operation): [string, 'bulkWrite', Call] => [
    `bulkWrite ${operation}`,
    'bulkWrite',
    (store, update, options) =>
      store.bulkWrite([
        { [operation]: { filter: FILTER, update, ...(options as object | undefined) } },
      ] as never),
  ]),
];

const SET_ITEM = { $set: { 'items.$[item].done': true } };

const UNDEFINED_CONDITIONS: [string, object, object | undefined, string][] = [
  ['a $pull', { $pull: { items: { id: undefined } } }, undefined, '$pull.items.id'],
  [
    'one of several $pull conditions',
    { $pull: { items: { done: true, id: undefined } } },
    undefined,
    '$pull.items.id',
  ],
  [
    'an operator in a $pull',
    { $pull: { tags: { $in: ['a', undefined] } } },
    undefined,
    '$pull.tags.$in.1',
  ],
  ['a $pullAll', { $pullAll: { tags: [undefined] } }, undefined, '$pullAll.tags.0'],
  [
    'an array filter',
    SET_ITEM,
    { arrayFilters: [{ 'item.id': undefined, 'item.done': false }] },
    'arrayFilters.0.item.id',
  ],
];

describe.each(METHODS)('Store.%s with an update', (_name, collectionMethod, call) => {
  test.each(UNDEFINED_CONDITIONS)(
    'rejects an undefined value in %s',
    async (_label, update, options, path) => {
      const { store, collection } = createStore();

      const error = await call(store, update as never, options as never).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ModelenceError);
      expect((error as Error).message).toContain(`'${path}' is undefined`);
      expect(collection[collectionMethod]).not.toHaveBeenCalled();
    }
  );

  test.each([
    ['conditions with a value', { $pull: { items: { id: 'a', done: null } } }, undefined],
    ['an array filter with a value', SET_ITEM, { arrayFilters: [{ 'item.id': 'a' }] }],
    ['an undefined value in $set', { $set: { title: undefined } }, undefined],
    ['an undefined $pull', { $pull: undefined, $set: { title: 'b' } }, undefined],
    ['a pipeline', [{ $set: { title: 'b' } }], undefined],
  ] as [string, object, object | undefined][])('accepts %s', async (_label, update, options) => {
    const { store, collection } = createStore();

    await call(store, update as never, options as never);

    expect(collection[collectionMethod]).toHaveBeenCalledTimes(1);
  });
});
