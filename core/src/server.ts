// The core service as a process (the API and its access checks are in app.ts).
//
// `node src/server.ts --detach` starts the server as a separate process and returns at once.
// The entrances use it, so that the core does not belong to the process tree of a chat.
// SOLOMONS_RING_OWNER_PID: the plugin worker's process; while it lives, the core does not end
// when idle (step 2).

import { spawn } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startCore } from './app.ts';
import { config, CORE_DIR, LAST_GOOD_SETTINGS } from './config.ts';
import { rotateLog } from './log-file.ts';

if (process.argv.includes('--detach')) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url)], {
    cwd: config.dataDir,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  });
  child.unref();
  process.exit(0);
}

mkdirSync(config.dataDir, { recursive: true });
// The cache holds reply text: only this user may read the folder (Windows: the profile's own rights).
if (process.platform !== 'win32') {
  try {
    chmodSync(config.dataDir, 0o700);
  } catch {
    // Not our folder (SOLOMONS_RING_DATA): its rights stay.
  }
}
const logFile = join(config.dataDir, 'core.log');
/** The log holds events and numbers only, never reply text. */
function log(msg: string): void {
  try {
    rotateLog(logFile);
    appendFileSync(logFile, `${new Date().toISOString()} ${msg}\n`);
  } catch {
    // The log is optional.
  }
}

// A settings file without problems becomes the fallback for a later broken one.
if (config.settingsProblems.length === 0 && existsSync(config.settingsFile)) {
  try {
    copyFileSync(config.settingsFile, join(config.dataDir, LAST_GOOD_SETTINGS));
  } catch (e) {
    log(`cannot keep the last valid settings: ${(e as Error).message}`);
  }
}

const owner = Number(process.env.SOLOMONS_RING_OWNER_PID);
const core = await startCore(config, {
  log,
  ownerPid: Number.isInteger(owner) && owner > 0 ? owner : undefined,
  onExit: (code) => process.exit(code),
  // A development tool, off without this file (shadow.ts).
  shadowFile: join(CORE_DIR, 'shadow.local.json'),
}).catch(() => undefined);

if (core) {
  process.on('SIGINT', () => core.close('SIGINT'));
  process.on('SIGTERM', () => core.close('SIGTERM'));
  process.on('SIGBREAK', () => core.close('SIGBREAK'));
}
