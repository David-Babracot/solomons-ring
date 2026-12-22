// The state of the panel's check tab, apart from its drawing (`panel.tsx`): what it asks the worker,
// and which answers still count. It imports nothing of Orca, so the tests play through the timing
// (an answer that comes after a clear, after a newer question, or after the panel was closed).

import type { CheckGroup, CheckGroupsAnswer, CheckStatus, PanelState } from '../protocol.ts';

export interface CheckView {
  /** The recent replies; null: not loaded. */
  groups: CheckGroup[] | null;
  groupsError: string | null;
  /** The key of the chosen group. */
  choice: string | null;
  status: CheckStatus;
}

export const EMPTY_VIEW: CheckView = { groups: null, groupsError: null, choice: null, status: { state: 'none' } };

export interface CheckViewDeps {
  /** A request to the worker (`plugin.request`). */
  ask<T>(name: string, input?: unknown): Promise<T>;
  get(): CheckView;
  set(view: CheckView): void;
  tabOpen(): boolean;
  openTab(): void;
  /** Asks for the panel's whole state, which brings the worker's report about the check (`sync`). */
  refresh(): void;
  sleep(ms: number): Promise<void>;
  now(): number;
}

const POLL_MS = 2000;
/** A command that asked for the tab longer ago does not move the person any more. */
const ASKED_MS = 60_000;

export class CheckFollower {
  private deps: CheckViewDeps;
  /** Questions are counted: an answer counts only while no newer question was asked. */
  private statusQuestions = 0;
  private listQuestions = 0;
  /** The loop that follows a running check; 0: none. A new panel or a new loop replaces it. */
  private loop = 0;
  private loops = 0;
  private clears = 0;
  private askedAt: number | null = null;
  private signal: AbortSignal | undefined;

  constructor(deps: CheckViewDeps) {
    this.deps = deps;
  }

  /** A panel opens; `signal` ends with it. Answers to an earlier panel do not count any more. */
  mount(signal: AbortSignal): void {
    this.signal = signal;
    this.invalidate();
    signal.addEventListener('abort', () => {
      if (this.signal === signal) this.invalidate();
    });
  }

  private invalidate(): void {
    this.statusQuestions++;
    this.listQuestions++;
    this.loop = 0;
  }

  private change(part: Partial<CheckView>): void {
    this.deps.set({ ...this.deps.get(), ...part });
  }

  private async askStatus(name: string, input?: unknown): Promise<{ status: CheckStatus; fresh: boolean }> {
    const mine = ++this.statusQuestions;
    const status = await this.deps.ask<CheckStatus>(name, input);
    const fresh = mine === this.statusQuestions;
    if (fresh) this.change({ status });
    return { status, fresh };
  }

  /** Loads the list. `newest`: choose the newest reply, else keep the choice while it exists. */
  async load(newest = false): Promise<void> {
    const mine = ++this.listQuestions;
    try {
      const r = await this.deps.ask<CheckGroupsAnswer>('sr.check.groups');
      if (mine !== this.listQuestions) return;
      // From before or after a clear that this panel has not seen: `sync` drops the texts and loads.
      if (r.clears !== this.clears) return this.deps.refresh();
      const { choice } = this.deps.get();
      const keep = !newest && choice !== null && r.groups.some((g) => g.key === choice);
      this.change({ groups: r.groups, groupsError: r.error ?? null, choice: keep ? choice : (r.groups[0]?.key ?? null) });
    } catch (e) {
      if (mine === this.listQuestions) this.change({ groupsError: (e as Error).message });
    }
  }

  choose(key: string): void {
    this.change({ choice: key });
  }

  /** Shows the tab with the newest reply chosen. Nothing is sent before the person starts. */
  open(): void {
    this.deps.openTab();
    void this.load(true);
  }

  /** The stored translations were cleared: no text of the check stays, and no late answer brings one back. */
  drop(): void {
    this.statusQuestions++;
    this.listQuestions++;
    this.deps.set(EMPTY_VIEW);
  }

  /**
   * The worker's short report with each state of the panel: drops texts that were cleared, follows
   * a check that this panel did not start (also after a poll that failed), and opens the tab when
   * the command asked for it.
   */
  sync(c: PanelState['check']): void {
    if (c.clears !== this.clears) {
      this.clears = c.clears;
      this.drop();
      if (this.deps.tabOpen()) void this.load();
    }
    const { status } = this.deps.get();
    if (c.state === 'running' || c.state !== status.state || c.id !== (status.id ?? null)) void this.follow();
    if (c.askedAt !== null && c.askedAt !== this.askedAt) {
      this.askedAt = c.askedAt;
      // Once only: a panel that opens later must not find the same request again.
      void this.deps.ask('sr.check.seen', { at: c.askedAt }).catch(() => {});
      if (this.deps.now() - c.askedAt < ASKED_MS) this.open();
    }
  }

  /** Asks every 2 seconds while a check runs; ends with the panel. */
  async follow(): Promise<void> {
    if (this.loop !== 0 || this.signal?.aborted) return;
    const mine = (this.loop = ++this.loops);
    try {
      while (this.loop === mine) {
        const { status, fresh } = await this.askStatus('sr.check.status');
        // An answer that no longer counts says nothing about the end of the check.
        if (fresh && status.state !== 'running') return;
        await this.deps.sleep(POLL_MS);
      }
    } catch {
      // `sync` starts again with the next state, which also shows when the worker is gone.
    } finally {
      if (this.loop === mine) this.loop = 0;
    }
  }

  /** Starts the check of the chosen reply; the answer names why the worker refused it, if it did. */
  async start(): Promise<CheckStatus['refused']> {
    const { groups, choice } = this.deps.get();
    const g = groups?.find((x) => x.key === choice);
    if (!g) return undefined;
    const { status } = await this.askStatus('sr.check.start', { ids: g.ids });
    void this.follow();
    return status.refused;
  }

  /** Stops the check that the person sees, never a newer one. */
  async cancel(): Promise<void> {
    const { id } = this.deps.get().status;
    if (id) await this.askStatus('sr.check.cancel', { id });
  }
}
