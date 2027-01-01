// The plugin worker owns the core service (PLAN-plugin.md step 2): it adopts a running core of
// the same version, replaces a core of another version (a plugin update), starts one when none
// runs, and starts it again when it disappears. The core is a separate process: it survives a
// worker restart, and while the worker lives (SOLOMONS_RING_OWNER_PID, POST /owner) it does not end
// when idle.
//
// Everything that touches the outside world comes in through `ManagerDeps`, so the tests can drive
// the manager without Orca, without a real core and without real processes.

export interface Health {
  name?: string;
  version?: string;
  pid?: number;
  owner_pid?: number | null;
  auth?: string;
  backend?: { state?: string; type?: string; remote?: boolean; last_error?: string | null; hint?: string | null; base_url?: string; url?: string | null };
  settings?: { file?: string; problems?: string[]; configured?: boolean };
  /** Core 0.12: whether the settings let the translator work, and why not. */
  translate_ready?: boolean;
  not_ready?: string | null;
  queue?: number;
  language?: string;
  language_name?: string;
  /** The relay's reports (core 0.11 and newer). */
  relay?: {
    version: string | null;
    last_chat_at: number | null;
    chats: number;
    claude: string | null;
    path?: string | null;
    problem: { at: number; kind: string; version: string } | null;
  };
}

/** The process that this worker started itself; only such a process is ever ended by force. */
export interface SpawnedCore {
  ended(): boolean;
  kill(): void;
}

export interface ManagerDeps {
  /** The core version that this plugin carries. */
  version: string;
  /** This worker's process id. */
  ownerPid: number;
  /** GET /health of the core on its port; undefined when nothing (or something else) answers. */
  health(): Promise<Health | undefined>;
  /** A POST with the core's token; the status code, or 0 when the core does not answer. */
  post(path: string, body: unknown): Promise<number>;
  /** Starts the core as a detached process with the owner and the API key in its environment. */
  spawnCore(): SpawnedCore | void;
  /** Stops a core of our data folder on another port; the reason when it cannot (core 0.21.0). */
  stopElsewhere?(): Promise<string | undefined>;
  /** Names a core that holds the data folder and does not answer. */
  holder?(): string | undefined;
  sleep(ms: number): Promise<void>;
  log(msg: string): void;
}

export type CoreState =
  | { kind: 'ready'; health: Health; note?: string }
  | { kind: 'starting' }
  | { kind: 'failed'; reason: string };

const isCore = (h: Health | undefined): h is Health => h?.name === 'solomons-ring-core';

export class CoreManager {
  private deps: ManagerDeps;
  private busy: Promise<CoreState> | undefined;
  state: CoreState = { kind: 'starting' };
  /** Why the old settings are in use, until the next restart. */
  private oldSettings: string | undefined;

  constructor(deps: ManagerDeps) {
    this.deps = deps;
  }

  /** Makes sure that a core of our version runs and that this worker owns it. One run at a time. */
  ensure(): Promise<CoreState> {
    return this.busy ?? this.queue(() => this.run());
  }

  /** True while a start, a replacement or a restart runs. */
  get working(): boolean {
    return this.busy !== undefined;
  }

  /** The health of the owned core, from the regular check; ignored while a run changes the core. */
  refresh(h: Health): void {
    if (!this.busy) this.state = { kind: 'ready', health: h, ...this.stays() };
  }

  /** Runs `job` after the current run; ensure() and restart() never overlap (review after step 4). */
  private queue(job: () => Promise<CoreState>): Promise<CoreState> {
    const before = this.busy ?? Promise.resolve(this.state);
    const p: Promise<CoreState> = before
      .catch(() => this.state)
      .then(job)
      .finally(() => {
        if (this.busy === p) this.busy = undefined;
      });
    this.busy = p;
    return p;
  }

  private async run(): Promise<CoreState> {
    const d = this.deps;
    const h = await d.health();
    if (isCore(h) && h.version === d.version) return this.adopt(h, 'adopted');
    if (isCore(h)) {
      d.log(`core ${h.version ?? '(no version)'} runs; this plugin carries ${d.version}: replacing it`);
      const gone = await this.stop(h);
      if (!gone) return this.set({ kind: 'failed', reason: `the old core ${h.version ?? ''} (pid ${h.pid ?? '?'}) does not stop` });
    } else if (h !== undefined) {
      return this.set({ kind: 'failed', reason: 'another program answers on the core port' });
    }
    return this.start();
  }

  /**
   * Stops a running core and keeps its model loaded; true when the port is free. Only through
   * `/shutdown` with the token: the pid in `/health` is not proof of anything (any program on the
   * port can name one), so the worker never ends a process by it (review after step 4).
   */
  private async stop(h: Health): Promise<boolean> {
    const d = this.deps;
    const code = await d.post('/shutdown', { keep_model: true });
    if (code !== 200) d.log(`core ${h.version ?? '?'} does not accept /shutdown (${code})`);
    for (let i = 0; i < 40; i++) {
      if (!isCore(await d.health())) return true;
      await d.sleep(250);
    }
    return false;
  }

  private async start(): Promise<CoreState> {
    const d = this.deps;
    this.set({ kind: 'starting' });
    const elsewhere = await d.stopElsewhere?.();
    if (elsewhere) return this.set({ kind: 'failed', reason: elsewhere });
    let child: SpawnedCore | void;
    try {
      child = d.spawnCore();
    } catch (e) {
      return this.set({ kind: 'failed', reason: (e as Error).message });
    }
    // A core that ends at its start leaves the port to another one, which may need a moment more.
    let after = 0;
    for (let i = 0; i < 80 && after < 8; i++) {
      await d.sleep(250);
      if (child?.ended()) after++;
      const h = await d.health();
      if (isCore(h)) {
        if (h.version !== d.version) return this.set({ kind: 'failed', reason: `a core ${h.version} started instead of ${d.version}` });
        return this.adopt(h, 'started');
      }
    }
    if (child?.ended()) return this.set({ kind: 'failed', reason: d.holder?.() ?? 'the core ended at its start; see core.log' });
    // A core that hangs would keep the lock of the data folder, and no later start could succeed.
    child?.kill();
    return this.set({ kind: 'failed', reason: 'the core did not answer within 20 s; see core.log' });
  }

  private async adopt(h: Health, how: string): Promise<CoreState> {
    const d = this.deps;
    if (h.owner_pid !== d.ownerPid) {
      const code = await d.post('/owner', { pid: d.ownerPid });
      if (code !== 200) return this.set({ kind: 'ready', health: h, note: `the core did not accept the owner (${code})` });
    }
    if (this.state.kind !== 'ready') d.log(`core ${h.version} ${how}, pid ${h.pid}`);
    return this.set({ kind: 'ready', health: { ...h, owner_pid: d.ownerPid }, ...this.stays() });
  }

  /**
   * Ends the core (keeping the model) and starts it again, for example after a settings change.
   * `change` takes the new settings: after the current run, which would otherwise wait for its core
   * at the new port. It returns a function that takes the old ones back when they differ: when no core
   * starts with the new settings, the service goes on with the old ones and says so.
   */
  restart(change?: () => (() => void) | void): Promise<CoreState> {
    return this.queue(async () => {
      this.oldSettings = undefined;
      const back = change?.();
      const now = await this.replace();
      if (now.kind !== 'failed' || !back) return now;
      this.deps.log(`the new settings do not work (${now.reason}): back to the old ones`);
      back();
      this.oldSettings = `the new settings do not work, the old ones stay in use: ${now.reason}`;
      const old = await this.run();
      return old.kind === 'ready' ? old : this.set(now);
    });
  }

  private stays(): { note?: string } {
    return this.oldSettings ? { note: this.oldSettings } : {};
  }

  private async replace(): Promise<CoreState> {
    const h = await this.deps.health();
    if (isCore(h) && !(await this.stop(h))) return this.set({ kind: 'failed', reason: 'the core does not stop' });
    return this.run();
  }

  private set(s: CoreState): CoreState {
    this.state = s;
    return s;
  }
}

/** A text of the plugin's string files (`plugin/i18n.ts`), with its `{name}` parts filled. */
export type Translate = (key: string, vars?: Record<string, string | number>) => string;

/**
 * The status bar item (step 5c): the icon `book` (a dictionary: Orca has no translate icon),
 * `pause` while paused, `warning` or `error`; the short name, also while paused; the tone; the
 * full name and the details in the tooltip.
 */
export type StatusIcon = 'book' | 'pause' | 'warning' | 'error';

/** The text, the icon and the tone of the status bar item for a state, in the user's language. */
export function statusOf(
  s: CoreState,
  t: Translate,
  extra: { paused?: boolean; relayProblem?: boolean; relayUpdated?: boolean } = {},
): { text: string; icon: StatusIcon; tone: 'neutral' | 'success' | 'warning' | 'danger'; tooltip: string } {
  const open = t('tip.open');
  if (s.kind === 'starting') return { text: t('status.starting'), icon: 'book', tone: 'neutral', tooltip: `${t('tip.starting')}\n${open}` };
  if (s.kind === 'failed') return { text: t('status.failed'), icon: 'error', tone: 'danger', tooltip: `${t('tip.failed', { reason: s.reason })}\n${open}` };
  const h = s.health;
  const b = h.backend ?? {};
  const state = b.state ? t(`state.${b.state}`) : '?';
  const lines = [t('tip.version', { version: h.version ?? '?' }), t('tip.translator', { type: b.type ?? '?', state: state.startsWith('state.') ? b.state ?? '?' : state })];
  const notReady = h.translate_ready === false;
  if (notReady) lines.push(t(h.not_ready === 'unconfigured' ? 'tip.unconfigured' : 'tip.notReady'));
  if (b.remote) lines.push(t('tip.remote'));
  if (b.last_error && !notReady) lines.push(t('tip.lastError', { error: b.last_error }));
  if (h.settings?.problems?.length) lines.push(t('tip.problems', { count: h.settings.problems.length }));
  if (extra.relayProblem) lines.push(t('tip.relayProblem'));
  if (extra.relayUpdated) lines.push(t('tip.relayUpdated'));
  if (s.note) lines.push(s.note);
  if (extra.paused) lines.unshift(t('tip.paused'));
  lines.push(open);
  const warn = notReady || Boolean(b.last_error) || Boolean(h.settings?.problems?.length) || Boolean(s.note) || Boolean(extra.relayProblem) || Boolean(extra.relayUpdated);
  if (extra.paused) return { text: t('status.paused'), icon: 'pause', tone: 'neutral', tooltip: lines.join('\n') };
  return { text: warn ? t('status.warn') : t('status.ready'), icon: warn ? 'warning' : 'book', tone: warn ? 'warning' : 'success', tooltip: lines.join('\n') };
}
