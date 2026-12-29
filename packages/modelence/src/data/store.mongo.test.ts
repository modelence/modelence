import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';

import { Store } from './store';
import { schema } from './types';

/*
  Runs against a real MongoDB, and only when this is set. For example:
  docker run --rm -d -p 27018:27017 mongo:7
  TEST_MONGODB_URI=mongodb://localhost:27018 npm test -- store.mongo
*/
const uri = process.env.TEST_MONGODB_URI;

describe.skipIf(!uri)('Store filters with undefined values on a real MongoDB', () => {
  const store = new Store('todos', {
    schema: {
      title: schema.string(),
      userId: schema.string().optional(),
      items: schema
        .array(schema.object({ id: schema.string(), done: schema.boolean() }))
        .optional(),
    },
    indexes: [],
  });
  const missing = undefined as unknown as string;
  let client: MongoClient;

  const readAll = () => store.rawCollection().find({}).sort({ title: 1 }).toArray();

  beforeAll(async () => {
    // The same option as in db/client.ts: it is what drops the undefined values.
    client = new MongoClient(uri as string, { ignoreUndefined: true });
    await client.connect();
    // Its own database, so the cleanup can't touch existing data.
    const db = client.db(`modelence_test_${randomUUID().replace(/-/g, '')}`);
    store.init({ db: () => db } as unknown as MongoClient);
  });

  beforeEach(async () => {
    await store.rawCollection().deleteMany({});
    await store.insertMany([
      { title: 'a', userId: 'one' },
      { title: 'b', userId: 'two' },
      { title: 'c', userId: undefined },
    ]);
  });

  afterAll(async () => {
    await store.getDatabase().dropDatabase();
    await client.close();
  });

  test('the driver alone matches every document', async () => {
    expect(await store.rawCollection().countDocuments({ userId: undefined })).toBe(3);
  });

  const update = { $set: { title: 'changed' } };
  const cases: [string, () => Promise<unknown>][] = [
    ['deleteMany', () => store.deleteMany({ userId: missing })],
    ['deleteMany with $in', () => store.deleteMany({ userId: { $in: [missing] } })],
    ['deleteMany with $or', () => store.deleteMany({ $or: [{ userId: missing }] })],
    ['deleteOne', () => store.deleteOne({ userId: missing })],
    ['updateMany', () => store.updateMany({ userId: missing }, update)],
    ['updateOne', () => store.updateOne({ userId: missing }, update)],
    ['upsertOne', () => store.upsertOne({ userId: missing }, update)],
    ['findOneAndDelete', () => store.findOneAndDelete({ userId: missing })],
    ['bulkWrite', () => store.bulkWrite([{ deleteMany: { filter: { userId: missing } } }])],
    ['findOne', () => store.findOne({ userId: missing })],
    ['fetch', () => store.fetch({ userId: missing })],
  ];

  test.each(cases)('%s throws and changes nothing', async (_name, run) => {
    const before = await readAll();

    await expect(run()).rejects.toThrow('without undefined values');

    expect(await readAll()).toEqual(before);
  });

  describe('in the conditions of an update', () => {
    const items = [
      { id: 'x', done: false },
      { id: 'y', done: false },
    ];
    const pull = { $pull: { items: { id: missing } } };
    const setDone = { $set: { 'items.$[item].done': true } };
    const arrayFilters = [{ 'item.id': missing, 'item.done': false }];
    const readItems = async () => (await store.requireOne({ title: 'd' })).items;

    beforeEach(async () => {
      await store.insertOne({ title: 'd', items });
    });

    test('the driver alone changes every object in the array', async () => {
      await store.rawCollection().updateOne({ title: 'd' }, setDone, { arrayFilters });
      expect((await readItems())?.map((item) => item.done)).toEqual([true, true]);

      await store.rawCollection().updateOne({ title: 'd' }, pull);
      expect(await readItems()).toEqual([]);
    });

    const updates: [string, () => Promise<unknown>][] = [
      ['updateOne', () => store.updateOne({ title: 'd' }, pull)],
      ['updateMany', () => store.updateMany({ title: 'd' }, pull)],
      ['findOneAndUpdate', () => store.findOneAndUpdate({ title: 'd' }, pull)],
      [
        'findOneAndUpdate with arrayFilters',
        () => store.findOneAndUpdate({ title: 'd' }, setDone, { arrayFilters }),
      ],
      [
        'bulkWrite',
        () => store.bulkWrite([{ updateOne: { filter: { title: 'd' }, update: pull } }]),
      ],
    ];

    test.each(updates)('%s throws and changes nothing', async (_name, run) => {
      await expect(run()).rejects.toThrow('without undefined values');

      expect(await readItems()).toEqual(items);
    });

    test('a defined condition still works', async () => {
      await store.updateOne({ title: 'd' }, { $pull: { items: { id: 'x' } } });

      expect(await readItems()).toEqual([items[1]]);
    });
  });

  test('inserts still leave undefined fields out', async () => {
    const [, , withoutUser] = await readAll();

    expect(withoutUser).not.toHaveProperty('userId');
  });

  test('a defined filter and an empty filter still work', async () => {
    expect((await store.deleteMany({ userId: 'one' })).deletedCount).toBe(1);
    expect((await store.deleteMany({})).deletedCount).toBe(2);
  });
});
