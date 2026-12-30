// The relay at a stable path (PLAN-plugin.md step 4). Orca's Claude Command setting names one
// program for good, so the worker copies the relay that this plugin version carries to
// `%LOCALAPPDATA%\solomons-ring\bin\` and writes its settings file there. A plugin update then
// never breaks the Command setting, and the relay stays (and runs `claude` unchanged) after the
// plugin is removed.
//
// On macOS the folder is `~/.local/share/solomons-ring/bin/`, and the program has no `.exe`.
//
// Windows locks the file of a running program against writing and deleting, but allows a rename.
// When chats run through the old relay, its file is renamed to `solomons-ring-relay.<n>.old` and
// the new file takes the name; old files that are no longer in use are deleted (the logic of
// `relay/deploy.py`). The new file is first copied beside the target and then renamed into place,
// so a chat that starts during the copy never runs half a file.

import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import { LOCALE_TAG } from './i18n.ts';

export const RELAY_EXE = process.platform === 'win32' ? 'solomons-ring-relay.exe' : 'solomons-ring-relay';
/** The systems that a relay exists for; `relay/dist/<platform>-<arch>/` holds its program. */
export const RELAY_SUPPORTED = process.platform === 'win32' || process.platform === 'darwin';
export const RELAY_PLATFORM = `${process.platform}-${process.arch}`;
export const RELAY_CFG = 'solomons-ring-relay.cfg';
export const RELAY_USER_CFG = 'solomons-ring-relay.user.cfg';
export const INSTRUCTION = 'instruction.md';

export interface RelayFiles {
  /** The relay that this plugin version carries. */
  sourceExe: string;
  /** The instruction for Claude (`relay/instruction.md`). */
  sourceInstruction: string;
  /** The stable folder, for example `%LOCALAPPDATA%\solomons-ring\bin`. */
  binDir: string;
}

export interface RelayInstall {
  /** `installed`: copied now; `current`: the stable copy was already this version. */
  status: 'installed' | 'current' | 'no-source' | 'failed';
  /** The path for Orca's Command setting. */
  path: string;
  detail?: string;
}

/** File operations that a test can replace (a locked file cannot be made on purpose). */
export interface Fs {
  unlink(path: string): void;
  rename(from: string, to: string): void;
}

const realFs: Fs = { unlink: unlinkSync, rename: renameSync };

const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');

/** Copies the relay and the instruction when they differ from the stable copy. */
export function installRelay(files: RelayFiles, fs: Fs = realFs): RelayInstall {
  const target = join(files.binDir, RELAY_EXE);
  try {
    // Also without a relay to copy: the settings file goes into this folder.
    mkdirSync(files.binDir, { recursive: true });
    if (!existsSync(files.sourceExe)) return { status: 'no-source', path: target, detail: `the plugin has no relay at ${files.sourceExe}` };
    // Old copies that no running chat uses any more.
    for (const name of readdirSync(files.binDir)) {
      if (/^solomons-ring-relay\.\d+\.old$/.test(name)) {
        try {
          fs.unlink(join(files.binDir, name));
        } catch {
          // Still in use by a running chat.
        }
      }
    }
    if (existsSync(files.sourceInstruction)) writeIfChanged(join(files.binDir, INSTRUCTION), readFileSync(files.sourceInstruction, 'utf8'));
    if (existsSync(target) && sha256(target) === sha256(files.sourceExe)) return { status: 'current', path: target };
    // A name of this worker run: two workers never share the staging file.
    const fresh = `${target}.${process.pid}.new`;
    copyFileSync(files.sourceExe, fresh);
    // A download or an archive may have lost the right to run (no effect on Windows).
    chmodSync(fresh, 0o755);
    try {
      replaceTarget(fresh, target, files.binDir, fs);
    } finally {
      try {
        fs.unlink(fresh);
      } catch {
        // Already renamed into place.
      }
    }
    return { status: 'installed', path: target };
  } catch (e) {
    return { status: 'failed', path: target, detail: (e as Error).message };
  }
}

/**
 * Puts `fresh` in place of `target` so that the target path never stays missing (review after
 * step 4): first a direct replace (one step; Windows refuses it while a chat runs the old file),
 * else the old file moves aside to `.<n>.old` and comes back when the new one cannot take its
 * place.
 */
function replaceTarget(fresh: string, target: string, binDir: string, fs: Fs): void {
  if (!existsSync(target)) return fs.rename(fresh, target);
  try {
    return fs.rename(fresh, target);
  } catch {
    // The old file is in use by a running chat.
  }
  let n = 1;
  while (existsSync(join(binDir, `solomons-ring-relay.${n}.old`))) n++;
  const aside = join(binDir, `solomons-ring-relay.${n}.old`);
  fs.rename(target, aside);
  try {
    fs.rename(fresh, target);
  } catch (e) {
    fs.rename(aside, target);
    throw e;
  }
}

export interface RelayOptions {
  dataDir: string;
  binDir: string;
  port: number;
  /** Pause: the relay changes nothing, also in running chats. */
  paused: boolean;
  /** The English original folded under the translation. */
  fold: boolean;
  locale?: string;
}

/**
 * The relay's settings file. No `claude` line (the relay finds `claude.exe` itself, also after a
 * Claude Code update moves it) and no `core_start` (only the worker starts the core; the decision
 * of 2026-12-06). The user's own lines go into `solomons-ring-relay.user.cfg`, which wins.
 */
export function relayConfig(o: RelayOptions, platform: NodeJS.Platform = process.platform): string {
  const { join } = platform === 'win32' ? win32 : posix;
  const on = (v: boolean) => (v ? 'on' : 'off');
  return [
    "# Written by the Solomon's Ring plugin; it is written again when the plugin starts and when",
    `# its settings change. Put your own lines in ${RELAY_USER_CFG} beside this file: they win.`,
    `plain = ${on(o.paused)}`,
    `core = 127.0.0.1:${o.port}`,
    `core_token_file = ${join(o.dataDir, 'core.token')}`,
    'deadline_ms = 60000',
    'prefetch = on',
    'questions = on',
    'question_deadline_ms = 20000',
    `fold = ${on(o.fold)}`,
    `instruction_file = ${join(o.binDir, INSTRUCTION)}`,
    'language = English',
    'log = on',
    `log_dir = ${o.dataDir}`,
    '',
  ].join(platform === 'win32' ? '\r\n' : '\n');
}

/** Writes a file only when its text changes (the relay reloads its settings by modification time). */
export function writeIfChanged(path: string, text: string): boolean {
  try {
    if (readFileSync(path, 'utf8') === text) return false;
  } catch {
    // No file yet.
  }
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, path);
  return true;
}

/** The plugin's own switches, in `plugin.json` in the data folder. */
export interface PluginState {
  paused: boolean;
  fold: boolean;
  /** Orca's UI language, as the panel last reported it (the worker has no locale of its own). */
  locale: string;
}

export const PLUGIN_STATE_FILE = 'plugin.json';

export function readPluginState(dataDir: string): PluginState {
  const state: PluginState = { paused: false, fold: true, locale: 'en' };
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, PLUGIN_STATE_FILE), 'utf8'));
    if (typeof raw.paused === 'boolean') state.paused = raw.paused;
    if (typeof raw.fold === 'boolean') state.fold = raw.fold;
    if (typeof raw.locale === 'string' && LOCALE_TAG.test(raw.locale)) state.locale = raw.locale;
  } catch {
    // No file yet: the defaults.
  }
  return state;
}

export function writePluginState(dataDir: string, state: PluginState): void {
  mkdirSync(dataDir, { recursive: true });
  writeIfChanged(join(dataDir, PLUGIN_STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
}
