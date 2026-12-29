import { acquireLock, releaseLock } from '@/lock';
import { Module } from '../app/module';
import { dbIndexUpdates, dbMigrations } from './db';
import { logError, logInfo } from '../telemetry';

export { claimIndexUpdate } from './indexUpdates';

export type MigrationScript = {
  version: number;
  description: string;
  handler: () => Promise<string | void>;
};

type MigrationRunOptions = {
  lockMode?: 'acquire' | 'skip';
};

export async function runMigrations(
  migrations: MigrationScript[],
  { lockMode = 'acquire' }: MigrationRunOptions = {}
) {
  if (migrations.length === 0) {
    return;
  }

  if (lockMode === 'acquire') {
    const hasLock = await acquireLock('migrations');

    if (!hasLock) {
      logInfo('Another instance is running migrations. Skipping migration run.', {
        source: 'migrations',
      });
      return;
    }
  }

  try {
    const versions = migrations.map(({ version }) => version);

    // A failed version still blocks later migrations if its script was removed,
    // unless a higher version has already completed (superseding the old failure).
    const existingVersions = await dbMigrations.fetch(
      { $or: [{ version: { $in: versions } }, { status: 'failed' }] },
      { projection: { version: 1, status: 1 } }
    );
    const existingVersionSet = new Set<number>();
    const failedVersions: number[] = [];
    let highestCompletedVersion = -Infinity;
    for (const { version, status } of existingVersions) {
      existingVersionSet.add(version);
      if (status === 'failed') {
        failedVersions.push(version);
      } else if (status === 'completed') {
        highestCompletedVersion = Math.max(highestCompletedVersion, version);
      }
    }
    if (failedVersions.length > 0) {
      const latestCompleted = await dbMigrations.fetch(
        { status: 'completed' },
        { sort: { version: -1 }, limit: 1, projection: { version: 1 } }
      );
      if (latestCompleted.length > 0) {
        highestCompletedVersion = Math.max(highestCompletedVersion, latestCompleted[0].version);
      }
    }
    let firstFailedVersion = Infinity;
    for (const version of failedVersions) {
      if (version > highestCompletedVersion) {
        firstFailedVersion = Math.min(firstFailedVersion, version);
      }
    }
    const pendingMigrations = migrations
      .filter(({ version }) => !existingVersionSet.has(version))
      .sort((a, b) => a.version - b.version);

    if (pendingMigrations.length === 0) {
      return;
    }

    logInfo(`Running migrations (${pendingMigrations.length})...`, {
      source: 'migrations',
    });
    let loggedBlockedByFailed = false;
    for (const { version, description, handler } of pendingMigrations) {
      if (version > firstFailedVersion) {
        if (!loggedBlockedByFailed) {
          logError(
            `Migrations blocked by failed migration v${firstFailedVersion}; delete or update its _modelenceMigrations record to continue`,
            {
              source: 'migrations',
            }
          );
          loggedBlockedByFailed = true;
        }
        continue;
      }
      logInfo(`Running migration v${version}: ${description}`, {
        source: 'migrations',
      });
      try {
        const output = await handler();
        const outputStr = (output || '').toString().trim();
        const maxSize = 15 * 1024 * 1024; // 15MB (leaving 1MB buffer for other fields and MongoDB overhead)
        const truncatedOutput =
          outputStr.length > maxSize
            ? outputStr.slice(0, maxSize) + '\n[Output truncated - exceeded size limit]'
            : outputStr;
        await dbMigrations.upsertOne(
          {
            version,
          },
          {
            $set: {
              version,
              status: 'completed',
              description,
              output: truncatedOutput,
              appliedAt: new Date(),
            },
          }
        );
        logInfo(`Migration v${version} complete`, {
          source: 'migrations',
        });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        await dbMigrations.upsertOne(
          {
            version,
          },
          {
            $set: {
              version,
              status: 'failed',
              description,
              output: message,
              appliedAt: new Date(),
            },
          }
        );
        logError(`Migration v${version} is failed: ${message}`, {
          source: 'migrations',
        });
        break;
      }
    }
  } finally {
    if (lockMode === 'acquire') {
      await releaseLock('migrations');
    }
  }
}

export function startMigrations(migrations: MigrationScript[]) {
  setTimeout(() => {
    runMigrations(migrations).catch((err) => {
      logError('Error running migrations:', { error: err });
    });
  }, 0);
}

export default new Module('_system.migration', {
  stores: [dbMigrations, dbIndexUpdates],
});
