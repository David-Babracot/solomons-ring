// What the worker does about the relay (plugin 0.10.0, PLAN-relay-download.md): it looks at the file
// at the stable path, says in which case it is, and installs another one only when the user pressed
// the button, except for a relay that was built on this PC (`relay/dist-local/`, development).
// Apart from the worker, so that it is tested without Orca.
//
// The right checksum does not prove that the system lets the relay start (a lost right to run, a virus
// scanner, a rule of a company). So each known file at the path is also started once with its version
// flag, and again when it changes; the panel offers its path to Orca only after that.

import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { PanelState, RelayProblem } from './protocol.ts';
import { downloadRelay, programPlatform, readPin, RelayError, sha256Of, type RelayFile, type RelayPin } from './relay-download.ts';
import { cleanStages, placeRelay, readRelay, RELAY_EXE, relayAt, restoreRightToRun, type PlaceIo, type RelayAtPath } from './relay-setup.ts';
import { relayVersion } from './support.ts';

export interface KeeperOptions {
  binDir: string;
  /** `relay/release.json` of this plugin version. */
  pinFile: string;
  /** A relay that was built on this PC; it wins when it exists. */
  localExe: string;
  /** `<platform>-<arch>` of this system. */
  platform: string;
  log(msg: string): void;
  /** A relay was replaced: chats that run now keep the old one. */
  onReplaced(): void;
  onChange?(): void;
  /** For tests. */
  download?: typeof downloadRelay;
  io?: Partial<PlaceIo>;
  /** Starts the relay at the path; the version that it names, or null. */
  probe?: (exe: string) => Promise<string | null>;
}

export type RelayView = Pick<PanelState['relay'], 'install' | 'version' | 'offered' | 'size' | 'working' | 'problem' | 'file' | 'checking'>;

/** A relay that did not start is tried again after this time: a virus scanner may have finished. */
const PROBE_AGAIN_MS = 60_000;

export class RelayKeeper {
  private o: KeeperOptions;
  private pin: RelayPin | null = null;
  private local: { sha256: string; version: string } | null = null;
  private job: { stop: AbortController; done: number; total: number; ended: Promise<void> } | null = null;
  private problem: RelayProblem | null = null;
  /** The last start of the file at the path; `runs` is null while it is not known yet. */
  private started: { state: string; runs: boolean | null; before: boolean | null; at: number; ended: Promise<void> } | null = null;
  readonly path: string;

  constructor(o: KeeperOptions) {
    this.o = o;
    this.path = join(o.binDir, RELAY_EXE);
    try {
      this.pin = readPin(o.pinFile);
    } catch (e) {
      this.problem = 'bad-pin';
      o.log(`relay: ${(e as Error).message}`);
    }
  }

  private get offered(): RelayFile | null {
    return this.pin?.files.get(this.o.platform) ?? null;
  }

  /** At the start of the worker. Nothing here waits: Orca ends a worker that is not ready in 10 s. */
  start(): void {
    cleanStages(this.o.binDir);
    let local = false;
    try {
      // A link would lead to a file that changes between its check and its use.
      local = lstatSync(this.o.localExe).isFile();
    } catch {
      // None: the usual case.
    }
    if (local) this.run(0, () => this.useLocal());
    else if (this.trusted()) this.check();
  }

  /** A relay built on this PC takes the path, as a download does: only the checked copy is started. */
  private async useLocal(): Promise<void> {
    const data = readRelay(this.o.localExe)?.data;
    if (!data) throw new RelayError('wrong-file', 'the relay of this PC is no plain file, or too large');
    const sha256 = sha256Of(data);
    const at = relayAt(this.path);
    let version: string | null;
    if (at.kind === 'file' && at.sha256 === sha256) {
      restoreRightToRun(this.path);
      version = await this.probe(this.path);
      if (version === null) throw new RelayError('blocked', 'the relay of this PC does not start');
    } else {
      version = await this.place(data, null, at, this.knownVersion(at) === undefined);
    }
    // Only now it counts: after an error, the published relay stays available in the panel.
    this.local = { sha256, version };
  }

  private async place(data: Buffer, version: string | null, before: RelayAtPath, save: boolean): Promise<string> {
    const named = await placeRelay({ binDir: this.o.binDir, data, version, before, save, signal: this.job?.stop.signal, io: this.o.io });
    this.o.log(`relay ${named} installed at ${this.path}`);
    if (before.kind === 'file') this.o.onReplaced();
    return named;
  }

  private probe(exe: string): Promise<string | null> {
    return (this.o.probe ?? ((e: string) => relayVersion(e, 10_000)))(exe);
  }

  /** The version of a file that this plugin knows; undefined for any other one. */
  private knownVersion(at: RelayAtPath): string | undefined {
    if (at.kind !== 'file') return undefined;
    if (this.local?.sha256 === at.sha256) return this.local.version;
    return this.pin?.known.get(`${this.o.platform}:${at.sha256}`);
  }

  /** Whether the worker may start the file at the path: only one that this repository published, or this PC built. */
  trusted(): boolean {
    return this.knownVersion(relayAt(this.path)) !== undefined;
  }

  /** Whether Orca and this worker can use the path: the known relay that lies there now has started. */
  async ready(): Promise<boolean> {
    // Another file may take the path while the first one starts: then that one has to start too.
    for (let i = 0; i < 3; i++) {
      this.check();
      const started = this.started;
      if (!started) return false;
      await started.ended;
      const at = relayAt(this.path);
      if (at.kind === 'file' && at.state === started.state) return started.runs === true && this.knownVersion(at) !== undefined;
    }
    return false;
  }

  /** Starts a known relay once, in the background, when it changed since the last time. */
  private check(again = false): void {
    const at = relayAt(this.path);
    const version = this.knownVersion(at);
    if (at.kind !== 'file' || version === undefined) return void (this.started = null);
    const last = this.started;
    if (last?.state === at.state && (last.runs === null || (!again && (last.runs || Date.now() - last.at < PROBE_AGAIN_MS)))) return;
    restoreRightToRun(this.path);
    // Read again just before the start: still the file that is known.
    const now = relayAt(this.path, true);
    if (now.kind !== 'file' || now.sha256 !== at.sha256) return void (this.started = null);
    // Until the answer comes, the last one for the same file counts.
    const started = { state: now.state, runs: null as boolean | null, before: last?.state === at.state ? last.runs : null, at: Date.now(), ended: Promise.resolve() };
    started.ended = this.probe(this.path)
      .catch(() => null)
      .then((v) => {
        started.runs = v === version;
        started.at = Date.now();
        if (!started.runs) this.o.log(`the relay at ${this.path} does not start${v === null ? '' : `: it names itself ${v}`}`);
        if (this.started === started) this.o.onChange?.();
      });
    this.started = started;
  }

  view(): RelayView {
    if (!this.job) this.check();
    const at = relayAt(this.path);
    const version = this.knownVersion(at);
    const offered = this.offered;
    const wanted = this.local?.sha256 ?? offered?.sha256;
    const stopped = at.kind === 'file' && this.started?.state === at.state && (this.started.runs ?? this.started.before) === false;
    const install: RelayView['install'] =
      at.kind === 'foreign'
        ? 'link'
        : version !== undefined
          ? stopped
            ? 'blocked'
            : at.kind === 'file' && at.sha256 === wanted
              ? 'current'
              : 'older'
          : !offered && !this.local
            ? 'unsupported'
            : at.kind === 'missing'
              ? 'missing'
              : 'unknown';
    const known = this.started !== null && at.kind === 'file' && this.started.state === at.state && (this.started.runs ?? this.started.before) !== null;
    return {
      install,
      checking: version !== undefined && !known,
      version: version ?? null,
      offered: offered?.version ?? null,
      size: offered?.size ?? null,
      working: this.job ? { done: this.job.done, total: this.job.total } : null,
      problem: this.problem,
      file: install === 'unknown' && at.kind === 'file' ? at.sha256 : null,
    };
  }

  /**
   * The button in the panel. It returns at once; `view` shows the progress and the result.
   * `replace`: the checksum of the unknown file that the panel showed when the user agreed to replace it.
   */
  install(replace?: string): void {
    const file = this.offered;
    if (this.job) return;
    const before = relayAt(this.path, true);
    if (this.local) {
      // Development: the same relay again, or once more a start of the one that is there.
      this.problem = null;
      if (before.kind === 'file' && before.sha256 === this.local.sha256) return this.check(true);
      return this.run(0, () => this.useLocal());
    }
    if (!file) return;
    const known = this.knownVersion(before) !== undefined;
    if (before.kind === 'foreign') {
      this.problem = 'link';
      return;
    }
    // The panel showed another case, or another file, than the one that is there now.
    if (before.kind !== 'missing' && !known && !(before.kind === 'file' && before.sha256 === replace)) {
      this.problem = before.kind === 'unreadable' ? 'no-rights' : 'changed';
      return;
    }
    if (before.kind === 'file' && before.sha256 === file.sha256) {
      // The right file that did not start: another attempt.
      this.problem = null;
      return this.check(true);
    }
    this.run(file.size, async (job) => {
      const data = await (this.o.download ?? downloadRelay)(file, { signal: job.stop.signal, onProgress: (done) => (job.done = done) });
      if (programPlatform(data) !== this.o.platform) throw new RelayError('wrong-file', 'a program for another system');
      await this.place(data, file.version, before, !known);
    });
  }

  private run(total: number, work: (job: NonNullable<RelayKeeper['job']>) => Promise<void>): void {
    const job = { stop: new AbortController(), done: 0, total, ended: Promise.resolve() };
    this.job = job;
    this.problem = null;
    job.ended = (async () => {
      try {
        await work(job);
      } catch (e) {
        this.problem = e instanceof RelayError ? e.problem : 'failed';
        this.o.log(`relay not installed: ${this.problem}: ${(e as Error).message}`);
      } finally {
        this.job = null;
        this.check();
        this.o.onChange?.();
      }
    })();
  }

  /** For tests: no installation and no start of the relay runs any more. */
  async idle(): Promise<void> {
    await this.job?.ended;
    await this.started?.ended;
  }

  /** The worker ends: a download stops, and nothing is installed any more. */
  dispose(): void {
    this.job?.stop.abort();
  }
}
