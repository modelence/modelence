import { Store } from '../data/store';
import { schema } from '../data/types';

export const dbMigrations = new Store('_modelenceMigrations', {
  schema: {
    version: schema.number(),
    status: schema.enum(['completed', 'failed']),
    description: schema.string().optional(),
    output: schema.string().optional(),
    appliedAt: schema.date(),
  },
  indexes: [{ key: { version: 1 }, unique: true }, { key: { version: 1, status: 1 } }],
});

/**
 * Holds a single document with the start time of the newest instance that updated
 * the store indexes. The lock document can't hold it, as it's deleted on release.
 */
export const dbIndexUpdates = new Store('_modelenceIndexUpdates', {
  schema: {
    _id: schema.string(),
    startedAt: schema.date(),
  },
  indexes: [],
});
