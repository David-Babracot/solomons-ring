// The logs of the data folder stay small: a log above the limit is put aside as `<file>.1` (one old
// part is kept), and a new one begins.

import { renameSync, statSync } from 'node:fs';

export const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** Never throws: when the rename fails (another program holds the file), the log goes on growing. */
export function rotateLog(file: string, max: number = MAX_LOG_BYTES): boolean {
  try {
    if (statSync(file).size <= max) return false;
    renameSync(file, `${file}.1`);
    return true;
  } catch {
    return false;
  }
}
