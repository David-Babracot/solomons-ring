// `core.json` in the data folder names the port of the running core (core 0.21.0), so the plugin
// worker finds a core that still runs on the port of the settings before. The worker runs in Orca's
// Bun runtime: nothing here may need `node:sqlite` (the lock is in data-folder.ts).

import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const RUNNING_FILE = 'core.json';

export interface RunningCore {
  port: number;
  pid: number;
  /** The core holds the data folder and does not listen yet. */
  starting?: boolean;
}

/** The core that wrote `core.json` last. After an abrupt end the file stays: ask the port. */
export function readRunning(dataDir: string): RunningCore | undefined {
  try {
    const { port, pid, starting } = JSON.parse(readFileSync(join(dataDir, RUNNING_FILE), 'utf8'));
    return Number.isInteger(port) && port > 0 && port < 65536 && Number.isInteger(pid) ? { port, pid, ...(starting === true ? { starting } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

export function writeRunning(dataDir: string, running: RunningCore, log: (msg: string) => void): void {
  const file = join(dataDir, RUNNING_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(running), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    // The core works without it.
    log(`${RUNNING_FILE} not written: ${(e as Error).message}`);
  }
}

/** Removes the entry of this core only. */
export function clearRunning(dataDir: string, port: number): void {
  const running = readRunning(dataDir);
  if (running?.pid !== process.pid || running.port !== port) return;
  try {
    rmSync(join(dataDir, RUNNING_FILE), { force: true });
  } catch {
    // In use: the next core writes it again.
  }
}
