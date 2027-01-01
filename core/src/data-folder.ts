// One core for one data folder (core 0.21.0). Two cores on different ports would write the same
// token file, and the clients of the first one would get 401. The lock is SQLite's lock on an empty
// file: the system releases it when the process ends in any way, so it never becomes stale.

import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const LOCK_FILE = 'core.lock';

/** How long a new core waits for the core before it, which may still be ending. */
export const LOCK_WAIT_MS = 5000;

const SQLITE_BUSY = 5;

/**
 * Takes the lock of the data folder: a function that releases it, or undefined when another core
 * still holds it after `waitMs`. Throws when the folder cannot be locked: without the lock, a second
 * core could take the token away from the first one.
 */
export async function lockDataFolder(dataDir: string, waitMs: number): Promise<(() => void) | undefined> {
  const until = Date.now() + waitMs;
  for (;;) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(join(dataDir, LOCK_FILE));
      db.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
      let held: DatabaseSync | undefined = db;
      return () => {
        held?.close();
        held = undefined;
      };
    } catch (e) {
      try {
        db?.close();
      } catch {
        // Never opened.
      }
      if (((e as { errcode?: number }).errcode ?? 0) % 256 !== SQLITE_BUSY) {
        throw new Error(`the data folder cannot be locked (${LOCK_FILE}): ${(e as Error).message}`);
      }
    }
    if (Date.now() >= until) return undefined;
    await new Promise((r) => setTimeout(r, 100));
  }
}
