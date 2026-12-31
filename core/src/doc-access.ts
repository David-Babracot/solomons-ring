// Which documents `/mcp` may translate for a caller without the token (core 0.21.0). Orca cannot
// send a token to the MCP server of a plugin manifest, so any program that reaches 127.0.0.1 could
// have a private .md file sent to the translator. A document is allowed when
// - the relay saw Claude call the tool for it (`POST /documents/expect`, with the token), or
// - it lies in a folder where an agent of Orca works: the working folder of a chat (each request of
//   the relay names it), of a terminal agent or of a workspace (the plugin worker reports them), or
// - the user allowed it in the panel.
// The home folder and everything above it never count as a folder of work: too much lies in them.
//
// Two steps: the name that the caller gives must belong to such a place before the disk is touched
// (so an unknown caller learns nothing about files, and on Windows no network drive is asked);
// then the real path decides, without links. The caller gets this real path back and works with it.
//
// This keeps out programs that cannot read the token: other users of this computer, programs in a
// sandbox. A program that runs as this user can read the token file, as it can read the documents.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';

export const DOCUMENTS_FILE = 'documents.json';

export const REFUSED =
  'this document is not in a folder where Orca runs an agent, so it is not translated. The user can allow it: open the Solomon\'s Ring panel in Orca, tab "Manage", section "Documents", and allow the file or its folder; then call translate_document again.';

const DAY = 24 * 60 * 60_000;
/** A folder that no agent used for this long is forgotten. */
const FOLDER_DAYS = 30;
const MAX_FOLDERS = 500;
const MAX_EXPECTED = 500;
const MAX_BLOCKED = 5;
/** The relay sees the tool call and tells the core at about the time when Claude makes it. */
const EXPECT_WAIT_MS = 3000;

/**
 * A local path: on Windows a drive letter (`C:\...`), never a network or device path
 * (`\\server\share`, `//server/share`, `\\?\...`): touching one makes Windows connect to that
 * server with the user's credentials (review after step 4). Elsewhere one leading slash.
 */
export function localPath(p: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') return /^[A-Za-z]:[\\/]/.test(p) && !p.includes('\0');
  return p.startsWith('/') && !p.startsWith('//') && !p.includes('\0');
}

/** For names only: Windows and macOS usually ignore the case. The real path then decides exactly. */
const folded = (p: string) => (process.platform === 'linux' ? p : p.normalize('NFC').toLowerCase());
/** Compares the resolved names exactly: `relative` would ignore the case on Windows. */
const inside = (path: string, folder: string): boolean => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
/** The same drive letter in both cases. */
const drive = (p: string) => p.replace(/^[a-z]:/, (d) => d.toUpperCase());

/** The real path, as the disk spells it; for a file that does not exist, the real path of its nearest folder and the rest. */
export function realOf(path: string): string {
  let at = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return drive(join(realpathSync.native(at), ...rest));
    } catch {
      if (dirname(at) === at) return drive(resolve(path));
      rest.unshift(basename(at));
      at = dirname(at);
    }
  }
}

export interface BlockedDocument {
  id: string;
  name: string;
  folder: string;
  /** What the user allows: the folder, or only this file when the folder holds the home folder. */
  scope: 'folder' | 'file';
}

/** A place that the user allowed: its real path, and the name by which it was asked for. */
interface Approved {
  path: string;
  as: string;
}

/** `changed`: the entry leads to another place than the panel showed, and shows it now. */
export type Decision = 'ok' | 'changed' | 'unknown' | 'not-saved';

export class DocAccess {
  private file: string;
  private homes: string[];
  private waitMs: number;
  /** Folders of work, by their given and their real name, and when an agent used them last. */
  private folders = new Map<string, number>();
  private approved: Approved[] = [];
  /** Documents that the relay announced: the real path, the given name, and until when. */
  private expected = new Map<string, { as: string; until: number }>();
  private blocked: Array<BlockedDocument & { path: string; as: string }> = [];
  private waiting = new Set<() => void>();
  private log: (msg: string) => void;
  private unsaved = false;

  constructor(dataDir: string, log: (msg: string) => void, opts: { home?: string; waitMs?: number } = {}) {
    this.file = join(dataDir, DOCUMENTS_FILE);
    this.log = log;
    const home = resolve(opts.home ?? homedir());
    this.homes = [home, realOf(home)];
    this.waitMs = opts.waitMs ?? EXPECT_WAIT_MS;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      for (const [k, v] of Object.entries(raw.folders ?? {})) if (typeof v === 'number' && localPath(k) && this.usable(k)) this.folders.set(k, v);
      for (const a of Array.isArray(raw.approved) ? raw.approved : []) if (typeof a?.path === 'string' && typeof a.as === 'string' && localPath(a.path)) this.approved.push({ path: a.path, as: a.as });
    } catch {
      // No file yet.
    }
  }

  /** A folder of work: not the home folder, nothing above it, no root. */
  private usable(folder: string): boolean {
    return isAbsolute(folder) && parse(folder).root !== folder && !this.homes.some((h) => inside(folded(h), folded(folder)));
  }

  private save(): boolean {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ folders: Object.fromEntries(this.folders), approved: this.approved }), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, this.file);
      this.unsaved = false;
    } catch (e) {
      this.unsaved = true;
      this.log(`${DOCUMENTS_FILE} not written: ${(e as Error).message}`);
    }
    return !this.unsaved;
  }

  /** Tries again what could not be written (the core calls it every minute). */
  upkeep(): void {
    if (this.unsaved) this.save();
  }

  private wake(): void {
    for (const f of [...this.waiting]) f();
  }

  /** An agent of Orca works in this folder. */
  learn(folder: unknown): void {
    if (typeof folder !== 'string' || !localPath(folder) || folder.length > 4096) return;
    const given = resolve(folder);
    const now = Date.now();
    const known = this.folders.get(given);
    // Every request of the relay names its folder: only the first one of a day changes the file.
    if ((known !== undefined && now - known < DAY) || !this.usable(given)) return;
    const real = realOf(given);
    if (!localPath(real) || !this.usable(real)) return;
    for (const f of new Set([given, real])) this.folders.set(f, now);
    for (const [f, at] of this.folders) if (now - at > FOLDER_DAYS * DAY) this.folders.delete(f);
    const old = [...this.folders].sort((a, b) => a[1] - b[1]);
    for (const [f] of old.slice(0, Math.max(0, old.length - MAX_FOLDERS))) this.folders.delete(f);
    this.save();
    this.wake();
  }

  /** The relay saw Claude call the tool for this document: the file that the name means now. */
  expect(path: string): void {
    const now = Date.now();
    for (const [p, e] of this.expected) if (e.until < now) this.expected.delete(p);
    const real = realOf(path);
    this.expected.delete(real);
    this.expected.set(real, { as: resolve(path), until: now + DAY });
    for (const p of [...this.expected.keys()].slice(0, Math.max(0, this.expected.size - MAX_EXPECTED))) this.expected.delete(p);
    this.wake();
  }

  /** Whether the name belongs to an allowed place, without a look at the disk. */
  private known(path: string): boolean {
    const now = Date.now();
    const p = folded(resolve(path));
    for (const [real, e] of this.expected) if (e.until > now && (folded(e.as) === p || folded(real) === p)) return true;
    for (const a of this.approved) if (inside(p, folded(a.path)) || inside(p, folded(a.as))) return true;
    for (const [f, at] of this.folders) if (now - at <= FOLDER_DAYS * DAY && inside(p, folded(f))) return true;
    return false;
  }

  /** Whether this real path is allowed now. */
  private allowsReal(real: string): boolean {
    const now = Date.now();
    if ((this.expected.get(real)?.until ?? 0) > now) return true;
    for (const a of this.approved) if (inside(real, a.path)) return true;
    for (const [f, at] of this.folders) if (now - at <= FOLDER_DAYS * DAY && inside(real, f)) return true;
    return false;
  }

  /** The real path of an allowed document, or undefined. */
  private find(path: string): string | undefined {
    if (!this.known(path)) return undefined;
    const real = realOf(path);
    return localPath(real) && this.allowsReal(real) ? real : undefined;
  }

  /**
   * The real path of the document when a caller without the token may have it translated; waits a
   * moment for the relay, at most until `latest`.
   */
  async check(path: string, latest = Infinity): Promise<string | undefined> {
    const until = Math.min(latest, Date.now() + this.waitMs);
    for (;;) {
      const real = this.find(path);
      if (real !== undefined) return real;
      const left = until - Date.now();
      if (left <= 0) return undefined;
      await new Promise<void>((done) => {
        const end = () => {
          clearTimeout(timer);
          this.waiting.delete(end);
          done();
        };
        const timer = setTimeout(end, left);
        this.waiting.add(end);
      });
    }
  }

  /** Just before the file is read or written: the path still names itself, and is still allowed. */
  still(real: string): boolean {
    return realOf(real) === real && this.allowsReal(real);
  }

  /** Remembers a refused document, so that the user can allow it in the panel. No look at the disk. */
  refuse(path: string): void {
    this.block(resolve(path), resolve(path));
    this.log('a document outside the known folders was refused');
  }

  private block(path: string, as: string): void {
    const folder = dirname(path);
    const scope = this.usable(folder) ? 'folder' : 'file';
    const id = createHash('sha256').update(folded(scope === 'folder' ? folder : path)).digest('hex').slice(0, 16);
    this.blocked = [{ id, name: basename(path), folder, scope, path, as } as const, ...this.blocked.filter((b) => b.id !== id)].slice(0, MAX_BLOCKED);
  }

  /** The user's answer in the panel. A link that leads elsewhere is shown with its target first. */
  approve(id: unknown): Decision {
    const b = this.blocked.find((x) => x.id === id);
    if (!b) return 'unknown';
    const real = realOf(b.path);
    this.blocked = this.blocked.filter((x) => x !== b);
    if (!localPath(real)) return 'unknown';
    if (folded(real) !== folded(b.path)) {
      this.block(real, b.as);
      return 'changed';
    }
    // The other name of the folder counts only when it is a folder of work itself, not the home folder
    // in which a link to one file lies.
    const as = dirname(b.as);
    const place = b.scope === 'folder' ? { path: dirname(real), as: this.usable(as) && realOf(as) === dirname(real) ? as : dirname(real) } : { path: real, as: b.as };
    this.approved = [...this.approved.filter((a) => a.path !== place.path || a.as !== place.as), place];
    const saved = this.save();
    this.wake();
    return saved ? 'ok' : 'not-saved';
  }

  /** The user takes an allowed folder or file back. */
  revoke(path: unknown): Decision {
    const left = this.approved.filter((a) => a.path !== path);
    if (left.length === this.approved.length) return 'unknown';
    this.approved = left;
    return this.save() ? 'ok' : 'not-saved';
  }

  state(): { blocked: BlockedDocument[]; approved: string[]; unsaved: boolean } {
    return { unsaved: this.unsaved, blocked: this.blocked.map(({ path: _path, as: _as, ...b }) => b), approved: [...new Set(this.approved.map((a) => a.path))].sort() };
  }
}
