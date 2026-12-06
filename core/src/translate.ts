// Translation of one Markdown text: split, look up the cache, queue the missing pieces, wait
// until the deadline, and put the text together. The back end serves `maxConcurrency` pieces at
// a time (one for the managed PLaMo server); the queue serves pieces that a request waits for first, then the session on the screen, then the
// newest request.
//
// Prefetch: while Claude still writes, the relay sends the finished part of the reply. Its
// pieces enter the queue without a waiter and stay there until they are done, so the final
// request mostly finds them in the cache.

import type { Backend } from './backends/backend.ts';
import { cacheKey, type Store } from './cache.ts';
import { check, protect, unprotect } from './checks.ts';
import type { Config } from './config.ts';
import { glossaryFor, select, type Entry } from './glossary.ts';
import { profileFor, type LanguageProfile } from './languages/index.ts';
import { parse, render, slots, splitLong, type Form, type Slot } from './markdown.ts';

export interface TranslateRequest {
  text: string;
  cwd?: string;
  session?: string;
  /** Milliseconds from the arrival of the request. */
  deadlineMs?: number;
  /** 'document': the context sentence for documents. Default: a chat reply. */
  kind?: 'chat' | 'document';
  /** Background work (documents): chat replies and their prefetch go first. */
  background?: boolean;
}

export type Status = 'ok' | 'partial' | 'skipped' | 'unavailable';

export interface PrefetchResult {
  /** Pieces that entered the queue now. */
  queued: number;
  /** Pieces that were already in the cache or in the queue. */
  known: number;
}

export interface TranslateResult {
  text: string;
  status: Status;
  blocks: number;
  translated: number;
  cached: number;
  failed: number;
  late: number;
  skipped: number;
  ms: number;
}

/** The outcome of one piece. `out` undefined: stays English. */
interface PieceResult {
  out?: string;
  cached: boolean;
  failed: boolean;
}

interface Job {
  key: string;
  seq: number;
  session: string;
  order: number;
  waiters: number;
  started: boolean;
  /** Queued by a prefetch: stays in the queue without a waiter. */
  prefetch: boolean;
  /** Queued by background work only (documents). */
  background: boolean;
  /** Cancels the running piece when nobody wants it any more (step 1d). */
  controller: AbortController;
  run: (signal: AbortSignal) => Promise<PieceResult>;
  resolve: (r: PieceResult) => void;
  promise: Promise<PieceResult>;
}

export class Engine {
  private queue: Job[] = [];
  private inFlight = new Map<string, Job>();
  /** Pieces that run now; at most `backend.maxConcurrency`. */
  private running = 0;
  private seq = 0;
  /** At most this many prefetch pieces wait in the queue; the oldest leave first. */
  maxPrefetchQueued = 300;
  focus: string | undefined;
  private cfg: Config;
  private lang: LanguageProfile;
  private store: Store;
  private backend: Backend;
  private log: (msg: string) => void;

  constructor(cfg: Config, store: Store, backend: Backend, log: (msg: string) => void) {
    this.cfg = cfg;
    this.store = store;
    this.backend = backend;
    this.log = log;
    this.lang = profileFor(cfg.language);
  }

  private key(src: string, form: Form, context: string, entries: Entry[]): string {
    return cacheKey({ src, dir: `en-${this.cfg.language}`, form, context, glossary: entries, backend: this.backend.cacheId });
  }

  get queueLength(): number {
    return this.queue.length + this.running;
  }

  async translate(req: TranslateRequest): Promise<TranslateResult> {
    const t0 = Date.now();
    const session = req.session ?? '';
    const seq = ++this.seq;
    const lines = parse(req.text, this.lang.labelPunct);
    const all = slots(lines);
    const glossary = glossaryFor(this.cfg.commonGlossary, req.cwd, this.lang.code, this.cfg.trustedProjects);
    const base = req.kind === 'document' ? this.lang.docContext : this.lang.chatContext;
    const context = glossary.context ? `${base} ${glossary.context}` : base;

    const results = new Map<Slot, Promise<string | undefined>>();
    const counts = { translated: 0, cached: 0, failed: 0, late: 0, skipped: 0 };
    const own: Job[] = [];
    let order = 0;
    for (const s of all) {
      if (this.lang.isMostlyTarget(s.src)) {
        counts.skipped++;
        results.set(s, Promise.resolve(s.src));
        continue;
      }
      const pieces = splitLong(s.src, this.cfg.maxPieceChars).map((p) => {
        const entries = select(glossary.entries, p);
        const key = this.key(p, s.form, context, entries);
        const hit = this.store.get(key);
        if (hit) return Promise.resolve<PieceResult>({ out: hit.out, cached: true, failed: false });
        const job = this.enqueue(key, seq, session, order++, (signal) => this.translatePiece(p, s.form, context, entries, key, signal), false, req.background === true);
        own.push(job);
        return job.promise;
      });
      results.set(
        s,
        Promise.all(pieces).then((rs) => {
          if (rs.some((r) => r.out === undefined)) {
            if (rs.some((r) => r.failed)) counts.failed++;
            return undefined;
          }
          if (rs.every((r) => r.cached)) counts.cached++;
          else counts.translated++;
          return rs.map((r) => r.out).join(this.lang.joiner);
        }),
      );
    }
    this.pump();

    const deadline = req.deadlineMs ?? 30_000;
    const done = new Map<Slot, string | undefined>();
    const settled = Promise.all([...results].map(([s, p]) => p.then((v) => void done.set(s, v))));
    let timer: NodeJS.Timeout | undefined;
    // The deadline counts from the arrival of the request.
    await Promise.race([settled, new Promise((r) => (timer = setTimeout(r, Math.max(0, deadline - (Date.now() - t0)))))]);
    clearTimeout(timer);
    // Pieces that nobody waits for any more leave the queue; running ones are cancelled.
    for (const job of own) this.release(job);

    let missing = 0;
    const text = render(lines, (s) => {
      if (!done.has(s)) {
        counts.late++;
        missing++;
        return this.lang.untranslatedMark + s.src;
      }
      const v = done.get(s);
      if (v === undefined) {
        missing++;
        return this.lang.untranslatedMark + s.src;
      }
      return v;
    });
    const real = all.length - counts.skipped;
    let status: Status;
    if (real === 0) status = 'skipped';
    else if (missing === 0) status = 'ok';
    else if (missing < real) status = 'partial';
    else status = 'unavailable';
    const result: TranslateResult = { text: status === 'unavailable' || status === 'skipped' ? req.text : text, status, blocks: all.length, ...counts, ms: Date.now() - t0 };
    this.store.request({
      session,
      chars: req.text.length,
      blocks: all.length,
      cached: counts.cached,
      translated: counts.translated,
      failed: counts.failed,
      late: counts.late,
      skipped: counts.skipped,
      softWarnings: 0,
      waitMs: result.ms,
      status,
    });
    return result;
  }

  /** Queues the pieces of a finished part of a reply that is still being written. Returns at once. */
  prefetch(req: TranslateRequest): PrefetchResult {
    const session = req.session ?? '';
    const seq = ++this.seq;
    const glossary = glossaryFor(this.cfg.commonGlossary, req.cwd, this.lang.code, this.cfg.trustedProjects);
    const context = glossary.context ? `${this.lang.chatContext} ${glossary.context}` : this.lang.chatContext;
    const result: PrefetchResult = { queued: 0, known: 0 };
    let order = 0;
    for (const s of slots(parse(req.text, this.lang.labelPunct))) {
      if (this.lang.isMostlyTarget(s.src)) continue;
      for (const p of splitLong(s.src, this.cfg.maxPieceChars)) {
        const entries = select(glossary.entries, p);
        const key = this.key(p, s.form, context, entries);
        const shared = this.inFlight.get(key);
        if (shared) {
          // The chat wants a piece that is already queued (for example by a document): it leaves
          // the background, and it stays queued after the other caller stops waiting.
          shared.background = false;
          shared.prefetch = true;
          result.known++;
          continue;
        }
        if (this.store.get(key)) {
          result.known++;
          continue;
        }
        this.enqueue(key, seq, session, order++, (signal) => this.translatePiece(p, s.form, context, entries, key, signal), true, false);
        result.queued++;
      }
    }
    this.trimPrefetch();
    this.pump();
    return result;
  }

  private trimPrefetch(): void {
    const waiting = this.queue.filter((j) => j.prefetch && j.waiters <= 0);
    const extra = waiting.length - this.maxPrefetchQueued;
    if (extra <= 0) return;
    const drop = new Set(waiting.sort((a, b) => a.seq - b.seq || a.order - b.order).slice(0, extra));
    this.queue = this.queue.filter((j) => !drop.has(j));
    for (const job of drop) {
      this.inFlight.delete(job.key);
      job.resolve({ cached: false, failed: false });
    }
  }

  private enqueue(key: string, seq: number, session: string, order: number, run: (signal: AbortSignal) => Promise<PieceResult>, prefetch: boolean, background: boolean): Job {
    const existing = this.inFlight.get(key);
    if (existing) {
      // A chat request or a prefetch that wants the same piece lifts it out of the background.
      if (!background) existing.background = false;
      if (!prefetch) {
        existing.waiters++;
        // A newer request lifts the shared piece to its own priority.
        existing.seq = Math.max(existing.seq, seq);
      }
      return existing;
    }
    let resolve!: (r: PieceResult) => void;
    const promise = new Promise<PieceResult>((r) => (resolve = r));
    const job: Job = { key, seq, session, order, waiters: prefetch ? 0 : 1, started: false, prefetch, background, controller: new AbortController(), run, resolve, promise };
    this.inFlight.set(key, job);
    this.queue.push(job);
    return job;
  }

  private release(job: Job): void {
    job.waiters--;
    // A prefetched piece stays: the next request of the same reply will want it.
    if (job.waiters > 0 || job.prefetch) return;
    if (!job.started) {
      this.queue = this.queue.filter((j) => j !== job);
      this.inFlight.delete(job.key);
      job.resolve({ cached: false, failed: false });
    } else {
      // A running piece that nobody waits for stops, so that it frees its slot (and, with a
      // cloud API, costs nothing more). Its retry does not start. A new request for the same
      // piece starts a new job instead of joining this one.
      if (this.inFlight.get(job.key) === job) this.inFlight.delete(job.key);
      job.controller.abort(new Error('nobody waits for this piece'));
    }
  }

  private next(): Job | undefined {
    if (!this.queue.length) return undefined;
    let best = 0;
    // Levels: a chat request waits (3), a chat prefetch (2), background work such as documents (1).
    const level = (j: Job) => (j.background ? 1 : j.waiters > 0 ? 3 : 2);
    const rank = (j: Job) => [level(j), j.session === this.focus ? 1 : 0, j.seq, -j.order];
    const better = (a: number[], b: number[]) => {
      for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return a[k] > b[k];
      return false;
    };
    for (let i = 1; i < this.queue.length; i++) {
      if (better(rank(this.queue[i]), rank(this.queue[best]))) best = i;
    }
    return this.queue.splice(best, 1)[0];
  }

  private pump(): void {
    while (this.running < Math.max(1, this.backend.maxConcurrency)) {
      const job = this.next();
      if (!job) return;
      this.running++;
      job.started = true;
      job
        .run(job.controller.signal)
        .catch((e: Error): PieceResult => {
          if (job.controller.signal.aborted) this.log('translation cancelled: nobody waits');
          else this.log(`translation error: ${e.message}`);
          return { cached: false, failed: false };
        })
        .then((r) => {
          if (this.inFlight.get(job.key) === job) this.inFlight.delete(job.key);
          job.resolve(r);
          this.running--;
          this.pump();
        });
    }
  }

  private async translatePiece(src: string, form: Form, context: string, entries: Entry[], key: string, signal: AbortSignal): Promise<PieceResult> {
    const maxTokens = Math.min(2048, 96 + Math.ceil(src.length * 1.2));
    // Japanese terms go to the translator as code spans, so it copies them exactly.
    const guarded = protect(src, this.lang);
    let last: { out: string; hard: string[] } | undefined;
    // A failed hard check gets the next try that the back end offers.
    for (const f of this.backend.attempts(form)) {
      signal.throwIfAborted();
      const c = await this.backend.translate({ text: guarded.text, from: 'en', to: this.cfg.language, context, glossary: entries, form: f, maxTokens, signal });
      let out = unprotect(c.text, guarded.spans);
      if (form === 'plain') out = this.lang.finishPlain(out);
      const r = check(src, out, entries, c.truncated, this.lang);
      if (r.hard.length === 0) {
        this.store.put(key, out, r.soft);
        return { out, cached: false, failed: false };
      }
      last = { out, hard: r.hard };
    }
    if (!last) throw new Error('the back end offers no attempt');
    // The failure table (local SQLite) keeps the details; the log keeps only the kinds of failure,
    // because a code span or a span of the target language is text of the reply.
    this.store.failure(src, last.out, last.hard);
    this.log(`check failed: ${[...new Set(last.hard.map((h) => h.split(':')[0]))].join('; ')}`);
    return { cached: false, failed: true };
  }
}
