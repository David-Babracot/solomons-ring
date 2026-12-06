// The back end `llama-server` with PLaMo 3 Translate, under the user's server rules
// (HANDOVER.md section 6, option A of section 8.7):
// 1. A PLaMo server that already runs is used and never stopped or changed.
// 2. Otherwise the core checks the free GPU memory and starts its own server (settings: port).
// 3. The core stops only its own server: after the idle time, and when the core ends.
// 4. Nothing in the folders of llama-server and of the model is modified.
// 5. When the draft model exists and the GPU has room for it, the own server runs with
//    speculative decoding (settings: draftModel); otherwise it runs without.

import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { LlamaServerSettings } from '../config.ts';
import type { Form } from '../markdown.ts';
import { isLoopback, type Backend, type PieceRequest, type Translation } from './backend.ts';
import { buildPrompt, PROMPT_VERSION, STOP } from './plamo-prompt.ts';

const run = promisify(execFile);

/**
 * A Windows tool by its full path in the system folder, not by a search of PATH (review after
 * step 4); `extra` are other usual places. The bare name only when none exists (other systems).
 */
export function systemTool(name: string, extra: string[] = [], env: Record<string, string | undefined> = process.env): string {
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir;
  const candidates = [...(root ? [join(root, 'System32', `${name}.exe`)] : []), ...extra];
  return candidates.find((p) => existsSync(p)) ?? name;
}

const nvidiaSmi = () =>
  systemTool('nvidia-smi', [join(process.env.ProgramW6432 ?? process.env.ProgramFiles ?? 'C:\\Program Files', 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe')]);

export type ServerState = 'off' | 'starting' | 'ready' | 'unavailable';

async function getJson(url: string, timeoutMs: number): Promise<any | undefined> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    if (!r.ok) return undefined;
    return await r.json();
  } catch {
    return undefined;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class LlamaServerBackend implements Backend {
  readonly cacheId: string;
  /** The own server runs with one slot (`-np 1`); a second request would only wait there. */
  readonly maxConcurrency = 1;
  /** The managed server and the borrowed ones listen on 127.0.0.1; a fixed `url` may be elsewhere. */
  readonly remote: boolean;
  state: ServerState = 'off';
  url: string | undefined;
  own = false;
  pid: number | undefined;
  lastError: string | undefined;
  /** Whether the own server runs with the draft model; null for a borrowed or adopted server. */
  draft: boolean | null = null;
  private starting: Promise<string> | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private unavailableUntil = 0;
  private cfg: LlamaServerSettings;
  private dataDir: string;
  private log: (msg: string) => void;
  private pidFile: string;

  constructor(cfg: LlamaServerSettings, dataDir: string, log: (msg: string) => void) {
    this.cfg = cfg;
    this.dataDir = dataDir;
    this.log = log;
    this.pidFile = join(dataDir, 'plamo.pid');
    this.remote = cfg.url !== undefined && !isLoopback(cfg.url);
    this.cacheId = `llama-server|${cfg.modelId}|plamo-prompt-${PROMPT_VERSION}`;
    if (cfg.url) {
      this.url = cfg.url;
      this.state = 'ready';
    }
  }

  status() {
    return {
      type: 'llama-server',
      remote: this.remote,
      model: this.cfg.modelId,
      state: this.state,
      url: this.url ?? null,
      own: this.own,
      pid: this.pid ?? null,
      draft: this.draft,
      last_error: this.lastError ?? null,
    };
  }

  /** PLaMo answers the same request with the same text (temperature 0): the second try drops the form key. */
  attempts(form: Form): Array<Form | undefined> {
    return [form, undefined];
  }

  /** Starts PLaMo early, for example when the user sends a message. Errors are kept in the state. */
  warm(): void {
    this.ensure().catch(() => {});
  }

  async ensure(): Promise<string> {
    this.touch();
    if (this.state === 'ready' && this.url) return this.url;
    if (this.starting) return this.starting;
    if (this.state === 'unavailable' && Date.now() < this.unavailableUntil) {
      throw new Error(this.lastError ?? 'PLaMo is unavailable');
    }
    this.starting = this.find()
      .then((url) => {
        this.url = url;
        this.state = 'ready';
        this.lastError = undefined;
        this.touch();
        return url;
      })
      .catch((e: Error) => {
        this.state = 'unavailable';
        this.lastError = e.message;
        this.unavailableUntil = Date.now() + 60_000;
        this.log(`plamo unavailable: ${e.message}`);
        throw e;
      })
      .finally(() => {
        this.starting = undefined;
      });
    this.state = 'starting';
    return this.starting;
  }

  private async find(): Promise<string> {
    // A server that this core started before, and that still runs (the core was restarted).
    const ownPid = this.readPid();
    for (const port of this.cfg.scanPorts) {
      const props = await getJson(`http://127.0.0.1:${port}/props`, 1500);
      if (props !== undefined && JSON.stringify(props).toLowerCase().includes('plamo')) {
        this.own = port === this.cfg.port && ownPid !== undefined && alive(ownPid);
        this.pid = this.own ? ownPid : undefined;
        this.draft = null;
        this.log(`plamo found on port ${port} (${this.own ? 'own, adopted' : 'borrowed'})`);
        return `http://127.0.0.1:${port}`;
      }
    }
    return this.start();
  }

  private readPid(): number | undefined {
    try {
      const pid = Number(readFileSync(this.pidFile, 'utf8').trim());
      return Number.isInteger(pid) && pid > 0 ? pid : undefined;
    } catch {
      return undefined;
    }
  }

  private async gpuFreeMiB(): Promise<number | undefined> {
    try {
      const { stdout } = await run(nvidiaSmi(), ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { timeout: 20_000, windowsHide: true });
      const v = Number(stdout.trim().split(/\r?\n/)[0]);
      return Number.isFinite(v) ? v : undefined;
    } catch (e) {
      const err = e as NodeJS.ErrnoException & { signal?: string; killed?: boolean; stdout?: string; stderr?: string };
      const said = `${err.stdout ?? ''} ${err.stderr ?? ''}`.replace(/\s+/g, ' ').trim().slice(0, 300);
      this.log(`nvidia-smi failed: code=${err.code ?? ''} signal=${err.signal ?? ''} killed=${err.killed ?? ''} output=${said}`);      return undefined;
    }
  }

  private async start(): Promise<string> {
    const { server, model } = this.cfg;
    if (!server || !model) throw new Error('no PLaMo server runs, and backend.server or backend.model is not set in the settings file');
    if (!existsSync(server)) throw new Error(`llama-server is missing: ${server}`);
    if (!existsSync(model)) throw new Error(`the model file is missing: ${model}`);
    const free = await this.gpuFreeMiB();
    if (free === undefined || free < this.cfg.needFreeMiB) {
      throw new Error(`not enough free GPU memory: ${free ?? 'unknown'} MiB < ${this.cfg.needFreeMiB} MiB`);
    }
    mkdirSync(this.dataDir, { recursive: true });
    const logFd = openSync(join(this.dataDir, 'llama-server.log'), 'a');
    const t0 = Date.now();
    const draft = existsSync(this.cfg.draftModel) && free >= this.cfg.needFreeMiB + this.cfg.draftExtraMiB;
    const args = ['-m', model, '-ngl', '99', '-c', '4096', '-np', '1', '--port', String(this.cfg.port), '--host', '127.0.0.1'];
    if (draft) {
      args.push('--spec-type', 'draft-simple', '-md', this.cfg.draftModel, '-ngld', '99', '--spec-draft-n-max', String(this.cfg.draftMax));
    }
    let child;
    try {
      child = spawn(server, args, { detached: true, windowsHide: true, stdio: ['ignore', 'ignore', logFd] });
    } finally {
      // The child has its own handle of the log; the core's handle is no longer needed.
      closeSync(logFd);
    }
    let exited = false;
    child.on('exit', () => {
      exited = true;
    });
    child.on('error', () => {
      exited = true;
    });
    child.unref();
    if (!child.pid) throw new Error('cannot start llama-server');
    this.pid = child.pid;
    this.own = true;
    this.draft = draft;
    writeFileSync(this.pidFile, String(child.pid));
    this.log(`plamo starting: pid ${child.pid}, GPU free ${free} MiB, draft ${draft ? 'on' : existsSync(this.cfg.draftModel) ? 'off (not enough GPU memory)' : 'off (no draft model)'}`);
    const url = `http://127.0.0.1:${this.cfg.port}`;
    for (let i = 0; i < 480; i++) {
      if (exited) {
        this.forgetOwn();
        throw new Error('llama-server exited during the start; see llama-server.log');
      }
      const h = await getJson(`${url}/health`, 1000);
      if (h?.status === 'ok') {
        this.log(`plamo ready after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
        return url;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    await this.stop();
    throw new Error('llama-server did not become ready');
  }

  private forgetOwn(): void {
    this.own = false;
    this.pid = undefined;
    rmSync(this.pidFile, { force: true });
  }

  private touch(): void {
    if (this.cfg.url) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      // A server that is still loading is not idle.
      if (this.starting) return this.touch();
      if (this.own) {
        this.log('plamo idle: stopping the own server');
        this.stop().catch(() => {});
      } else if (this.state === 'ready') {
        // A borrowed server is never stopped; it is looked up again at the next use.
        this.state = 'off';
        this.url = undefined;
      }
    }, this.cfg.idleMs);
    this.idleTimer.unref();
  }

  async stop(): Promise<void> {
    clearTimeout(this.idleTimer);
    if (this.cfg.url) return;
    if (this.own && this.pid !== undefined) {
      try {
        await run(systemTool('taskkill'), ['/PID', String(this.pid), '/T', '/F'], { windowsHide: true });
      } catch {
        // Already gone.
      }
      this.forgetOwn();
    }
    this.state = 'off';
    this.url = undefined;
  }

  stopSync(): void {
    if (this.own && this.pid !== undefined) {
      try {
        process.kill(this.pid);
      } catch {
        // Already gone.
      }
      this.forgetOwn();
    }
  }

  translate(req: PieceRequest): Promise<Translation> {
    return this.complete(buildPrompt(req.from, req.to, req.text, req.context, req.glossary, req.form), req.maxTokens, req.signal);
  }

  private async complete(prompt: string, nPredict: number, cancel?: AbortSignal): Promise<Translation> {
    for (let attempt = 0; ; attempt++) {
      const url = await this.ensure();
      const t0 = Date.now();
      try {
        const r = await fetch(`${url}/completion`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt, temperature: 0, n_predict: nPredict, stop: STOP, cache_prompt: true }),
          // A cancel closes the connection; llama-server then stops the generation.
          signal: cancel ? AbortSignal.any([AbortSignal.timeout(120_000), cancel]) : AbortSignal.timeout(120_000),
          // A redirect could carry the text to another server (review after step 4).
          redirect: 'error',
        });
        if (!r.ok) throw new Error(`llama-server answered ${r.status}`);
        const d: any = await r.json();
        this.touch();
        return {
          text: String(d.content ?? '').trim(),
          truncated: d.stop_type === 'limit' || d.stopped_limit === true,
          ms: Date.now() - t0,
          outTokens: d.timings?.predicted_n ?? d.tokens_predicted ?? 0,
        };
      } catch (e) {
        // The server may have gone away (stopped by its owner, or crashed). Look again once.
        // A cancel is not a server problem: no new search for a server.
        if (cancel?.aborted || attempt > 0 || this.cfg.url) throw e;
        this.log(`plamo request failed, looking for a server again: ${(e as Error).message}`);
        if (this.own && this.pid !== undefined && !alive(this.pid)) this.forgetOwn();
        this.state = 'off';
        this.url = undefined;
      }
    }
  }
}
