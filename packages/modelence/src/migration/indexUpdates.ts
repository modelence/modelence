import { dbIndexUpdates } from './db';

const INDEX_UPDATE_ID = 'indexes';

/**
 * Checks whether an instance may update the store indexes, and records it if so.
 * An older instance doesn't know the indexes of a newer one and would drop them.
 * Must be called while holding the migrations lock.
 *
 * @param startedAt - When this instance started, by the database clock
 * @returns false if a newer instance has already updated the indexes
 */
export async function claimIndexUpdate(startedAt: Date): Promise<boolean> {
  const lastUpdate = await dbIndexUpdates.findOne({ _id: INDEX_UPDATE_ID });
  if (lastUpdate && lastUpdate.startedAt > startedAt) {
    return false;
  }

  await dbIndexUpdates.upsertOne({ _id: INDEX_UPDATE_ID }, { $set: { startedAt } });
  return true;
}
