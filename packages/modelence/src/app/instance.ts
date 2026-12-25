import { createHash, randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

let instanceId: string | undefined;

// Random once-per-machine ID persisted in the user's home dir — outside any
// repo so it can never be committed and cloned. Containers without a writable
// home fall back to hostname, which is unique per container.
function getMachineKey(): string {
  try {
    const dir = path.join(os.homedir(), '.modelence');
    const file = path.join(dir, 'machine-id');
    try {
      const existing = fs.readFileSync(file, 'utf8').trim();
      if (existing) {
        return existing;
      }
    } catch {
      // Missing or unreadable — generate below.
    }
    const generated = randomUUID();
    fs.mkdirSync(dir, { recursive: true });
    const temporary = path.join(dir, `.machine-id-${generated}`);
    fs.writeFileSync(temporary, generated + '\n', { flag: 'wx' });
    try {
      if (publishKey(temporary, file, generated)) {
        return generated;
      }

      const existing = fs.readFileSync(file, 'utf8').trim();
      if (existing) {
        return existing;
      }

      // Only one launch may replace a blank file. Elect it with a complete
      // candidate, so another launch can read the same key during the rename.
      const repair = path.join(dir, '.machine-id-repair');
      if (!publishKey(temporary, repair, generated)) {
        let pending: string | undefined;
        try {
          pending = fs.readFileSync(repair, 'utf8').trim();
        } catch {
          // The winner may have moved the candidate into place already.
        }
        return fs.readFileSync(file, 'utf8').trim() || pending || os.hostname();
      }

      // A previous repair may have finished between our read and election.
      const winner = fs.readFileSync(file, 'utf8').trim();
      if (winner) {
        fs.unlinkSync(repair);
        return winner;
      }
      fs.renameSync(repair, file);
      return generated;
    } finally {
      try {
        fs.unlinkSync(temporary);
      } catch {
        // A cleanup failure must not change the identity already published.
      }
    }
  } catch {
    return os.hostname();
  }
}

// Publish without replacing a concurrent launch's key.
function publishKey(temporary: string, destination: string, key: string): boolean {
  try {
    try {
      fs.linkSync(temporary, destination);
    } catch (error) {
      // Some home filesystems cannot create hard links.
      if (!['EPERM', 'ENOTSUP', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code || '')) {
        throw error;
      }
      fs.writeFileSync(destination, key + '\n', { flag: 'wx' });
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw error;
  }
}

// Stable identity of "this working copy connected to this environment": the
// same directory reconnecting (e.g. a dev-server restart) presents the same
// ID, while the same directory pointed at a different environment gets a new
// one — containers.id is unique across environments in Studio.
export function getInstanceId(): string {
  if (!instanceId) {
    instanceId = createHash('sha256')
      .update(`${getMachineKey()}\n${process.cwd()}\n${process.env.MODELENCE_ENVIRONMENT_ID || ''}`)
      .digest('hex')
      .slice(0, 32);
  }
  return instanceId;
}

// A dev-time instance — a developer machine or a Studio sandbox, as marked by
// `modelence setup` — as opposed to a deployed cloud container.
export function isDevRuntime(): boolean {
  const runtime = process.env.MODELENCE_RUNTIME;
  return runtime === 'local' || runtime === 'sandbox';
}

// A developer's own machine — the only runtime that may force-take an
// environment lease held by another instance.
export function isLocalRuntime(): boolean {
  return process.env.MODELENCE_RUNTIME === 'local';
}

// For dev runtimes the container ID is the instance ID; cloud containers keep
// the Studio-issued MODELENCE_CONTAINER_ID.
export function getContainerId(): string | undefined {
  return isDevRuntime() ? getInstanceId() : process.env.MODELENCE_CONTAINER_ID;
}
