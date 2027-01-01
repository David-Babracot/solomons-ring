// The relay at a stable path (PLAN-plugin.md step 4). Orca's Claude Command setting names one
// program for good: `%LOCALAPPDATA%\solomons-ring\bin\solomons-ring-relay.exe`, on macOS
// `~/.local/share/solomons-ring/bin/solomons-ring-relay`. A plugin update then never breaks the
// Command setting, and the relay stays (and runs `claude` unchanged) after the plugin is removed.
//
// Orca starts every Claude chat through this path, so it must never become empty (plugin 0.10.0,
// PLAN-relay-download.md). A new relay is written into a private folder beside it, checked and
// started there once, and only then put in place in one step: a hard link when the path is empty
// (it fails when another worker was faster), else one rename over the old file. Windows refuses that
// rename while a chat runs the old file; then the old file stays. Until plugin 0.9.0 the old file
// was first renamed to `solomons-ring-relay.<n>.old`; such files are left alone, because one of them
// can be the last good copy.
//
// The worker starts the file at the path only when its checksum is the one of a published relay, or
// of the relay that was built on this PC.

import { execFile } from 'node:child_process';
import { chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, type Stats } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import { LOCALE_TAG } from './i18n.ts';
import { MAX_RELAY_BYTES, RelayError, sha256Of } from './relay-download.ts';
import { relayVersion } from './support.ts';

export const RELAY_EXE = process.platform === 'win32' ? 'solomons-ring-relay.exe' : 'solomons-ring-relay';
/** The systems that the relay can run on; `relay/release.json` names those that have a published one. */
export const RELAY_SUPPORTED = process.platform === 'win32' || process.platform === 'darwin';
export const RELAY_PLATFORM = `${process.platform}-${process.arch}`;
export const RELAY_CFG = 'solomons-ring-relay.cfg';
export const RELAY_USER_CFG = 'solomons-ring-relay.user.cfg';
export const INSTRUCTION = 'instruction.md';

export interface InstructionFiles {
  /** False: Claude calls the document tool only when the user asks (the switch in the panel). */
  autoDocuments?: boolean;
  /** The target language: the Japanese examples of the instruction are for Japanese only. */
  language?: string;
  /** The instruction for Claude (`relay/instruction.md`). */
  sourceInstruction: string;
  /** The stable folder, for example `%LOCALAPPDATA%\solomons-ring\bin`. */
  binDir: string;
}

const DOCUMENTS_HEADING = '# Markdown documents for the user';

/** The instruction without the rule that Claude has reports translated without a request. */
export function withoutAutoDocuments(text: string): string {
  const at = text.indexOf(DOCUMENTS_HEADING);
  if (at < 0) throw new Error('the instruction for Claude has no section on documents');
  const next = text.indexOf('\n# ', at + 1);
  const rule =
    '# Markdown documents\nCall the tool `translate_document` of the MCP server `solomons-ring` only when the user asks for a translation of a document. ' +
    'The language of a document follows the request of the user and the rules of the project.\n';
  return text.slice(0, at) + rule + (next < 0 ? '' : text.slice(next));
}

/** For other languages, the examples with Japanese data become general ones. */
export function withoutJapaneseExamples(text: string): string {
  return text
    .replace(/ For example, with Japanese data write .*$/m, ' For example, keep the name of a branch and a currency unit as the data writes them.')
    .replace(/: "Monthly costs of [^"]*", not "Costs of [^"]*"\./, ': "Monthly costs of <name> (<unit>)", not "Costs of <name> (<unit>)".');
}

/** Writes the instruction for Claude; new chats read it at their start. Throws when it cannot. */
export function writeInstruction(files: InstructionFiles): void {
  mkdirSync(files.binDir, { recursive: true });
  let text = readFileSync(files.sourceInstruction, 'utf8');
  if ((files.language ?? 'ja') !== 'ja') text = withoutJapaneseExamples(text);
  writeIfChanged(join(files.binDir, INSTRUCTION), files.autoDocuments === false ? withoutAutoDocuments(text) : text);
}

/** What lies at the path of the relay. */
export type RelayAtPath =
  | { kind: 'missing' }
  /** A link, a folder, or a file that is much too large for a relay: never read, never changed. */
  | { kind: 'foreign' }
  /** `state`: changes when the file, its content or its rights change. */
  | { kind: 'file'; sha256: string; state: string }
  | { kind: 'unreadable'; detail: string };

/**
 * The bytes of a plain file of at most `MAX_RELAY_BYTES`; null for anything else. One open file is
 * checked and read, so a file that takes the name in between is neither followed nor read.
 */
export function readRelay(path: string): { data: Buffer; state: string; mode: number } | null {
  const s = lstatSync(path);
  if (!s.isFile() || s.size > MAX_RELAY_BYTES) return null;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const open = fstatSync(fd);
    if (!open.isFile() || open.size > MAX_RELAY_BYTES) return null;
    // One byte more than allowed: a file that grows is noticed.
    const data = Buffer.alloc(Math.min(open.size, MAX_RELAY_BYTES) + 1);
    let n = 0;
    for (let got = 1; got > 0 && n < data.length; n += got) got = readSync(fd, data, n, data.length - n, null);
    if (n > open.size) return null;
    return { data: data.subarray(0, n), state: stateOf(s), mode: open.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}

const stateOf = (s: Stats) => [s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(':');

/** The last checksum of each path: the panel asks every 5 s. */
const hashed = new Map<string, { state: string; sha256: string }>();

/** Looks at the path without following a link and without starting anything. `fresh`: reads it in any case. */
export function relayAt(path: string, fresh = false): RelayAtPath {
  try {
    const last = hashed.get(path);
    if (!fresh && last?.state === stateOf(lstatSync(path))) return { kind: 'file', ...last };
    const file = readRelay(path);
    if (!file) return { kind: 'foreign' };
    const now = { state: file.state, sha256: sha256Of(file.data) };
    hashed.set(path, now);
    return { kind: 'file', ...now };
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unreadable', detail: (e as Error).message };
  }
}

/** macOS: a relay with the right checksum that lost its right to run gets it back. */
export function restoreRightToRun(path: string): void {
  if (process.platform === 'win32') return;
  try {
    const { mode } = statSync(path);
    if (!(mode & 0o100)) chmodSync(path, 0o755);
  } catch {
    // The next start of the relay shows it.
  }
}

const STAGE = /^\.install-(\d+)-/;

/** Deletes private folders of installations whose worker no longer runs. */
export function cleanStages(binDir: string): void {
  let names: string[] = [];
  try {
    names = readdirSync(binDir);
  } catch {
    return;
  }
  for (const name of names) {
    const pid = Number(STAGE.exec(name)?.[1]);
    if (!pid) continue;
    const path = join(binDir, name);
    try {
      // The number can belong to another program by now; then a later start deletes the folder.
      if (pid === process.pid || runs(pid)) continue;
      rmSync(path, { recursive: true, force: true });
    } catch {
      // Tried again at the next start.
    }
  }
}

function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export interface PlaceOptions {
  binDir: string;
  /** The program, with its checksum already compared. */
  data: Buffer;
  /** The version that it must answer with; null: any (a relay built on this PC). */
  version: string | null;
  /** What lay at the path when the user pressed the button. */
  before: RelayAtPath;
  /** Keeps a copy of the file that is replaced in `bin/saved/` (an unknown relay). */
  save?: boolean;
  signal?: AbortSignal;
  /** File operations and the first start, for tests. */
  io?: Partial<PlaceIo>;
}

export interface PlaceIo {
  link(from: string, to: string): void;
  rename(from: string, to: string): void;
  /** Starts the new program in its private folder; the version that it names, or null. */
  version(exe: string): Promise<string | null>;
  /** Asks the system about the new file before its first start; throws `blocked`. */
  accept(exe: string): Promise<void>;
}

const realIo: PlaceIo = {
  link: linkSync,
  rename: renameSync,
  version: (exe) => relayVersion(exe, 10_000),
  accept: process.platform === 'darwin' ? acceptedByMac : async () => {},
};

/** The signature fits the file, and the system did not mark it as a download from the internet. */
async function acceptedByMac(exe: string): Promise<void> {
  const ask = (program: string, args: string[]) => new Promise<boolean>((done) => execFile(program, args, { timeout: 10_000 }, (e) => done(!e)));
  if (!(await ask('/usr/bin/codesign', ['--verify', '--strict', exe]))) throw new RelayError('blocked', 'the signature does not fit');
  if (await ask('/usr/bin/xattr', ['-p', 'com.apple.quarantine', exe])) throw new RelayError('blocked', 'macOS marked the file as a download');
}

const code = (e: unknown) => (e as NodeJS.ErrnoException).code ?? '';

/**
 * Installs a relay and returns the version that it named. It throws a `RelayError`, and then the path holds what it held before. When the
 * worker ends at any moment, the path holds the old file or the complete new one; a path that was
 * empty can stay empty.
 */
export async function placeRelay(o: PlaceOptions): Promise<string> {
  const io = { ...realIo, ...o.io };
  const target = join(o.binDir, RELAY_EXE);
  const wanted = sha256Of(o.data);
  if (o.before.kind === 'foreign') throw new RelayError('link');
  if (o.before.kind === 'unreadable') throw new RelayError('no-rights', o.before.detail);
  let stage: string | undefined;
  try {
    mkdirSync(o.binDir, { recursive: true });
    // Only this user can enter it (mode 700).
    stage = mkdtempSync(join(o.binDir, `.install-${process.pid}-`));
    const fresh = join(stage, RELAY_EXE);
    writeFileSync(fresh, o.data, { mode: 0o755, flag: 'wx' });
    // The user's umask may have taken the right to run.
    chmodSync(fresh, 0o755);
    const intact = () => {
      const at = relayAt(fresh, true);
      return at.kind === 'file' && at.sha256 === wanted;
    };
    if (!intact()) throw new RelayError('wrong-file', 'changed on the disk');
    o.signal?.throwIfAborted();
    await io.accept(fresh);
    o.signal?.throwIfAborted();
    const version = await io.version(fresh);
    if (version === null || (o.version !== null && version !== o.version)) throw new RelayError('blocked', version === null ? 'the new program does not start' : `it names itself ${version}`);
    o.signal?.throwIfAborted();
    // A virus scanner may have taken the file away after its start.
    if (!intact()) throw new RelayError('blocked', 'the file changed after its first start');
    promote(fresh, target, stage, o, io);
    const now = relayAt(target, true);
    if (now.kind !== 'file' || now.sha256 !== wanted) throw new RelayError('changed');
    return version;
  } catch (e) {
    if (e instanceof RelayError) throw e;
    if (o.signal?.aborted) throw new RelayError('cancelled');
    throw new RelayError(['EACCES', 'EPERM', 'EROFS'].includes(code(e)) ? 'no-rights' : 'failed', (e as Error).message);
  } finally {
    if (stage) {
      try {
        rmSync(stage, { recursive: true, force: true });
      } catch {
        // Windows may still hold the file; the next start deletes the folder.
      }
    }
  }
}

/** A complete copy of the file in `bin/saved/`, or an error: a copy of an earlier attempt may be broken. */
function keepCopy(target: string, sha256: string, stage: string, binDir: string): void {
  const saved = join(binDir, 'saved');
  mkdirSync(saved, { recursive: true });
  const copy = join(stage, 'copy');
  const old = readRelay(target);
  if (!old) throw new RelayError('changed');
  writeFileSync(copy, old.data, { flag: 'wx' });
  // With its rights: put back by hand, it must run as before.
  chmodSync(copy, old.mode);
  const complete = (path: string) => {
    const at = relayAt(path, true);
    return at.kind === 'file' && at.sha256 === sha256;
  };
  if (!complete(copy)) throw new RelayError('changed');
  for (let n = 1; n < 100; n++) {
    const path = join(saved, `${sha256.slice(0, 16)}${n === 1 ? '' : `-${n}`}-${RELAY_EXE}`);
    if (complete(path)) return chmodSync(path, old.mode);
    try {
      linkSync(copy, path);
      return;
    } catch (e) {
      if (code(e) !== 'EEXIST') throw e;
    }
  }
  throw new RelayError('failed', 'no name for the copy of the old file');
}

/** The one step that changes the path. Nothing is awaited here. */
function promote(fresh: string, target: string, stage: string, o: PlaceOptions, io: PlaceIo): void {
  const now = relayAt(target, true);
  if (now.kind === 'missing') {
    // Also when a file was there before and is gone now: nothing can be lost.
    try {
      return io.link(fresh, target);
    } catch (e) {
      // Another worker was faster; the check after this step looks at its file.
      if (code(e) === 'EEXIST') return;
      if (['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK', 'EISDIR', 'UNKNOWN'].includes(code(e))) throw new RelayError('no-hard-link', (e as Error).message);
      throw e;
    }
  }
  // Another worker installed the same file, or something else than before lies there.
  if (now.kind === 'file' && now.sha256 === sha256Of(o.data)) return;
  if (now.kind !== 'file' || o.before.kind !== 'file' || now.sha256 !== o.before.sha256) throw new RelayError('changed');
  if (o.save) {
    keepCopy(target, now.sha256, stage, o.binDir);
    // Still the file that was saved and that the user agreed to replace.
    const again = relayAt(target, true);
    if (again.kind !== 'file' || again.sha256 !== now.sha256) throw new RelayError('changed');
  }
  try {
    io.rename(fresh, target);
  } catch (e) {
    if (process.platform === 'win32' ? ['EPERM', 'EACCES', 'EBUSY'].includes(code(e)) : code(e) === 'EBUSY') throw new RelayError('in-use', (e as Error).message);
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
  // A name of its own: two workers never share it.
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, path);
  return true;
}

/** The plugin's own switches, in `plugin.json` in the data folder. */
export interface PluginState {
  paused: boolean;
  fold: boolean;
  /** Claude has reports and memos translated without a request (plugin 0.9.0). */
  autoDocuments: boolean;
  /** Orca's UI language, as the panel last reported it (the worker has no locale of its own). */
  locale: string;
  /** When an update replaced the relay (epoch ms), until the user closes the notice (plugin 0.9.0). */
  relayUpdatedAt?: number;
}

export const PLUGIN_STATE_FILE = 'plugin.json';

export function readPluginState(dataDir: string): PluginState {
  const state: PluginState = { paused: false, fold: true, autoDocuments: true, locale: 'en' };
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, PLUGIN_STATE_FILE), 'utf8'));
    if (typeof raw.paused === 'boolean') state.paused = raw.paused;
    if (typeof raw.fold === 'boolean') state.fold = raw.fold;
    if (typeof raw.autoDocuments === 'boolean') state.autoDocuments = raw.autoDocuments;
    if (typeof raw.locale === 'string' && LOCALE_TAG.test(raw.locale)) state.locale = raw.locale;
    if (typeof raw.relayUpdatedAt === 'number' && Number.isFinite(raw.relayUpdatedAt)) state.relayUpdatedAt = raw.relayUpdatedAt;
  } catch {
    // No file yet: the defaults.
  }
  return state;
}

export function writePluginState(dataDir: string, state: PluginState): void {
  mkdirSync(dataDir, { recursive: true });
  writeIfChanged(join(dataDir, PLUGIN_STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
}
