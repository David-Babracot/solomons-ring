// The parallel test of a second model (core 0.17.0): a smaller PLaMo model translates the same
// pieces as the translator in use, on the CPU and afterwards, so that the two can be compared on
// real work. The user never sees its result, and an error here never reaches a chat.
//
// A development tool: it runs only when `core/shadow.local.json` exists and says `"enabled": true`.
// Git ignores that file, and no release carries it. The file is read again when it changes, so the
// test is switched on and off without a restart:
//   {"enabled": true, "server": "<llama-server.exe>", "model": "<model.gguf>", "port": 8190, "threads": 8}
//
// Each new translation is noted in the table `shadow` (`Store.shadowAdd`), so the queue survives a
// restart of the core. One piece runs at a time. The table holds conversation text like the cache
// and is cleared with it; `/health` shows numbers only.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { freemem } from 'node:os';
import { join } from 'node:path';
import type { Backend, PieceRequest, Translation } from './backends/backend.ts';
import { serverEnv } from './backends/llama-server.ts';
import { buildPrompt, STOP } from './backends/plamo-prompt.ts';
import type { Store } from './cache.ts';
import type { LanguageProfile } from './languages/profile.ts';
import { translateChecked } from './translate.ts';

export interface ShadowSettings {
  enabled: boolean;
  server: string;
  model: string;
  port: number;
  threads: number;
  /** Free main memory that the start needs, and below which a running server stops. */
  needFreeMiB: number;
  minFreeMiB: number;
  /** The server leaves the memory after this time without work. */
  idleMs: number;
}

const DEFAULTS: ShadowSettings = { enabled: false, server: '', model: '', port: 8190, threads: 8, needFreeMiB: 9000, minFreeMiB: 2500, idleMs: 120_000 };

/** The settings, or the reason why they cannot be used. */
export function parseShadowSettings(text: string): ShadowSettings | string {
  let raw: any;
  try {
    raw = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    return 'the file is not valid JSON';
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'the file is not a JSON object';
  const s = { ...DEFAULTS, ...raw } as ShadowSettings;
  if (typeof s.enabled !== 'boolean' || typeof s.server !== 'string' || typeof s.model !== 'string') return 'a value has the wrong type';
  for (const k of ['port', 'threads', 'needFreeMiB', 'minFreeMiB', 'idleMs'] as const) {
    if (!Number.isInteger(s[k]) || s[k] < 1) return `${k} must be a whole number above 0`;
  }
  if (s.port > 65535) return 'port must be at most 65535';
  return s;
}

export interface Launched {
  pid: number | undefined;
  exited: () => boolean;
}

export interface ShadowDeps {
  store: Store;
  lang: LanguageProfile;
  language: string;
  dataDir: string;
  file: string;
  /** Ports where the translator in use looks for its server: never used here. */
  reservedPorts: number[];
  log: (msg: string) => void;
  launch?: (server: string, args: string[]) => Launched;
  kill?: (pid: number) => void;
  freeMiB?: () => number;
  /** Factor for all waiting times (tests). */
  pace?: number;
}

/** At most this many pieces wait; newer ones are left out. */
const MAX_PENDING = 20_000;
/** A piece that fails this often without an answer is given up. */
const MAX_ERRORS = 3;

function launch(server: string, args: string[]): Launched {
  const child = spawn(server, args, { windowsHide: true, stdio: 'ignore', env: serverEnv() });
  let gone = false;
  child.on('exit', () => (gone = true));
  child.on('error', () => (gone = true));
  child.unref();
  return { pid: child.pid, exited: () => gone };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const samePath = (a: string, b: string) => a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase();

export class ShadowRunner implements Pick<Backend, 'attempts' | 'translate'> {
  state: 'off' | 'waiting' | 'starting' | 'running' | 'low-memory' | 'error' = 'off';
  lastError: string | undefined;
  private d: Required<ShadowDeps>;
  private pidFile: string;
  private settings: ShadowSettings | undefined;
  private readAt = -1;
  private pid: number | undefined;
  private launched: Launched | undefined;
  private ready = false;
  private stopped = false;
  private abort = new AbortController();
  private wake: (() => void) | undefined;
  private loop: Promise<void> | undefined;

  constructor(deps: ShadowDeps) {
    this.d = { launch, kill: (pid) => process.kill(pid), freeMiB: () => freemem() / 1048576, pace: 1, ...deps };
    this.pidFile = join(deps.dataDir, 'shadow.pid');
  }

  start(): void {
    this.loop ??= this.run().catch((e: Error) => {
      if (!this.stopped) this.d.log(`parallel test ended: ${e.message}`);
      this.killServer();
    });
  }

  /** For the engine: a new translation was stored. */
  added(key: string, context: string): void {
    if (this.stopped || !this.read()?.enabled) return;
    this.d.store.shadowAdd(key, context, MAX_PENDING);
    this.wake?.();
  }

  /** Ends at once, also the server: the next core starts its own. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.abort.abort(new Error('the core ends'));
    this.killServer();
    this.wake?.();
  }

  status(): Record<string, unknown> {
    const s = this.read();
    return { enabled: s?.enabled ?? false, state: this.state, model: s?.model ?? null, last_error: this.lastError ?? null, ...this.d.store.shadowSummary() };
  }

  /** PLaMo answers the same request with the same text, so the second try drops the form. */
  attempts(form: PieceRequest['form'] & string): Array<typeof form | undefined> {
    return [form, undefined];
  }

  async translate(req: PieceRequest): Promise<Translation> {
    const r = await fetch(`http://127.0.0.1:${this.settings!.port}/completion`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: buildPrompt(req.from, req.to, req.text, req.context, req.glossary, req.form), temperature: 0, n_predict: req.maxTokens, stop: STOP, cache_prompt: true }),
      signal: AbortSignal.any([AbortSignal.timeout(300_000), this.abort.signal]),
      redirect: 'error',
    });
    if (!r.ok) throw new Error(`the server answered ${r.status}`);
    const a: any = await r.json();
    return { text: String(a.content ?? '').trim(), truncated: a.stop_type === 'limit' || a.stopped_limit === true };
  }

  private read(): ShadowSettings | undefined {
    let at: number;
    try {
      at = statSync(this.d.file).mtimeMs;
    } catch {
      this.readAt = -1;
      return (this.settings = undefined);
    }
    if (at === this.readAt) return this.settings;
    this.readAt = at;
    let s: ShadowSettings | string;
    try {
      s = parseShadowSettings(readFileSync(this.d.file, 'utf8'));
    } catch (e) {
      s = (e as Error).message;
    }
    if (typeof s !== 'string' && s.enabled) {
      if (!existsSync(s.server)) s = 'llama-server is missing';
      else if (!existsSync(s.model)) s = 'the model file is missing';
      else if (this.d.reservedPorts.includes(s.port)) s = `port ${s.port} belongs to the translator in use`;
    }
    if (typeof s === 'string') {
      this.lastError = s;
      this.d.log(`parallel test off: ${s}`);
      return (this.settings = undefined);
    }
    this.lastError = undefined;
    this.d.log(`parallel test ${s.enabled ? 'on' : 'off'}`);
    return (this.settings = s);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms * this.d.pace);
      timer.unref();
    });
  }

  /** Like `sleep`, but a new translation or the end of the core wakes it. */
  private rest(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms * this.d.pace);
      timer.unref();
      const self = this;
      function done() {
        clearTimeout(timer);
        self.wake = undefined;
        resolve();
      }
      this.wake = done;
    });
  }

  private async run(): Promise<void> {
    let idleSince = Date.now();
    let errors = 0;
    while (!this.stopped) {
      const s = this.read();
      if (!s?.enabled) {
        this.killServer();
        this.state = this.lastError ? 'error' : 'off';
        await this.sleep(15_000);
        continue;
      }
      const job = this.d.store.shadowNext();
      if (!job) {
        this.state = 'waiting';
        if (Date.now() - idleSince > s.idleMs * this.d.pace) this.killServer();
        await this.rest(5_000);
        continue;
      }
      const free = this.d.freeMiB();
      if (free < (this.pid === undefined ? s.needFreeMiB : s.minFreeMiB)) {
        if (this.state !== 'low-memory') this.d.log(`parallel test waits: ${Math.round(free)} MiB of main memory free`);
        this.state = 'low-memory';
        this.killServer();
        await this.sleep(60_000);
        continue;
      }
      try {
        if (!this.ready) await this.startServer(s);
        if (this.stopped) return;
        this.state = 'running';
        const t0 = Date.now();
        const piece = { src: job.src, form: job.meta.form as 'polite' | 'plain', context: job.context, before: job.meta.before ?? '', entries: job.meta.entries };
        const r = await translateChecked(this, piece, this.d.lang, this.d.language, this.abort.signal);
        if (this.stopped) return;
        this.d.store.shadowDone(job.key, { ...r, ms: Date.now() - t0 });
        errors = 0;
        this.lastError = undefined;
      } catch (e) {
        if (this.stopped) return;
        this.lastError = (e as Error).message;
        this.state = 'error';
        this.d.log(`parallel test: ${this.lastError}`);
        const started = this.ready;
        this.killServer();
        // Only an error of the piece itself counts against it, not a failed start.
        if (started && ++errors >= MAX_ERRORS) {
          this.d.store.shadowDone(job.key, { out: '', hard: ['no answer'], soft: [], ms: 0 });
          errors = 0;
        }
        await this.sleep(60_000);
      }
      idleSince = Date.now();
    }
  }

  private async get(path: string, port: number): Promise<any | undefined> {
    try {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(2000), redirect: 'error' });
      return r.ok ? await r.json() : undefined;
    } catch {
      return undefined;
    }
  }

  private async startServer(s: ShadowSettings): Promise<void> {
    this.state = 'starting';
    const props = await this.get('/props', s.port);
    if (this.stopped) return;
    if (props !== undefined) {
      // A server that a crashed core left running.
      const pid = this.readPid();
      if (pid === undefined || !alive(pid) || !samePath(String(props.model_path ?? ''), s.model)) throw new Error(`port ${s.port} is used by another server`);
      this.pid = pid;
      this.ready = true;
      return;
    }
    const args = ['-m', s.model, '--device', 'none', '-ngl', '0', '-t', String(s.threads), '--prio', '-1', '-c', '4096', '-np', '1', '--port', String(s.port), '--host', '127.0.0.1'];
    this.launched = this.d.launch(s.server, args);
    this.pid = this.launched.pid;
    if (this.pid === undefined) throw new Error('cannot start llama-server');
    writeFileSync(this.pidFile, String(this.pid));
    for (let i = 0; i < 240 && !this.stopped; i++) {
      if (this.launched.exited()) throw new Error('llama-server ended during the start');
      if ((await this.get('/health', s.port))?.status === 'ok') {
        this.ready = true;
        this.d.log(`parallel test: server ready, pid ${this.pid}`);
        return;
      }
      await this.sleep(500);
    }
    if (!this.stopped) throw new Error('llama-server did not become ready');
  }

  private readPid(): number | undefined {
    try {
      const pid = Number(readFileSync(this.pidFile, 'utf8').trim());
      return Number.isInteger(pid) && pid > 0 ? pid : undefined;
    } catch {
      return undefined;
    }
  }

  private killServer(): void {
    if (this.pid === undefined) return;
    try {
      if (!this.launched?.exited()) this.d.kill(this.pid);
    } catch {
      // Already gone.
    }
    this.pid = undefined;
    this.launched = undefined;
    this.ready = false;
    rmSync(this.pidFile, { force: true });
  }
}
