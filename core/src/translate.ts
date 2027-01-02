// Translation of one Markdown text: split, look up the cache, queue the missing pieces, wait
// until the deadline, and put the text together. The back end serves `maxConcurrency` pieces at
// a time (one for the managed PLaMo server); the queue serves pieces that a request waits for first, then the session on the screen, then the
// newest request.
//
// Prefetch: while Claude still writes, the relay sends the finished part of the reply. Its
// pieces enter the queue without a waiter and stay there until they are done, so the final
// request mostly finds them in the cache.

import type { Backend, Translation } from './backends/backend.ts';
import { cacheKey, type Purpose, type Store, type TranslationMeta } from './cache.ts';
import { check, protect, protectNumbers, unprotect } from './checks.ts';
import type { Config } from './config.ts';
import { glossaryFor, select, type Entry } from './glossary.ts';
import { profileFor, type LanguageProfile } from './languages/index.ts';
import { parse, render, roleOf, slotsWithBefore, splitLong, tail, type Form, type Line, type Slot } from './markdown.ts';
import { folderLabel, type PieceStatus, type RecentPiece, type RecentRecord, type RecentStore } from './recent.ts';
import { VERSION } from './version.ts';

export interface TranslateRequest {
  /** Ends the request early: `translate` then throws its reason (core 0.21.0). */
  signal?: AbortSignal;
  text: string;
  cwd?: string;
  session?: string;
  /** Milliseconds from the arrival of the request. */
  deadlineMs?: number;
  /** 'document': the context sentence for documents. Default: a chat reply. */
  kind?: 'chat' | 'document';
  /** Background work (documents): chat replies and their prefetch go first. */
  background?: boolean;
  /** The text before this part of a document (core 0.20.0); a chat reply comes whole and needs none. */
  before?: string;
  /** What the tokens are counted for (core 0.20.0). Default: `other`. */
  purpose?: Purpose;
  /** Keep the pieces in the recent records for the translation check (core 0.18.0; chat replies of the relay only). */
  record?: boolean;
  /**
   * False: neither read nor write the cache, the failure table or the request statistics (core
   * 0.18.0: the explanations of a translation check, which may quote private text).
   */
  store?: boolean;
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

const metaOf = (form: Form, kind: TranslationMeta['kind'], entries: Entry[], before: string): TranslationMeta => ({
  form,
  kind,
  entries: entries.map((e) => ({ en: e.en, target: e.target })),
  ...(before ? { before } : {}),
});

/** The context with the text before the piece. The wording was tested on 2026-12-17 with PLaMo 8B and 31B. */
export function contextWith(context: string, before: string): string {
  return before ? `${context} The text directly before this one, for reference only: "${before}"` : context;
}

/**
 * Puts a neutral name (`UI_1`, `UI_2`, …) in place of each code span of `spans`. A translator
 * copies such a name, but it translates an English label in backticks: `Excluded domains` became
 * 「除外ドメイン」, so the check failed twice and the paragraph stayed English (2026-12-22).
 */
export function maskCodeSpans(text: string, spans: string[]): { text: string; names: Map<string, string> } {
  let prefix = 'UI_';
  while (text.includes(prefix)) prefix += '_';
  const names = new Map<string, string>();
  for (const span of spans) if (!names.has(span)) names.set(span, '`' + prefix + (names.size + 1) + '`');
  return { text: text.replace(/`[^`\n]+`/g, (s) => names.get(s) ?? s), names };
}

export function unmaskCodeSpans(text: string, names: Map<string, string>): string {
  let out = text;
  for (const [span, name] of names) out = out.split(name).join(span);
  return out;
}

const lostCodeSpans = (hard: string[]) => hard.filter((h) => h.startsWith('code span lost: ')).map((h) => h.slice('code span lost: '.length));

const numbersMissing = (r: { soft: string[] }) => r.soft.filter((s) => s.startsWith('number: ')).map((s) => s.slice('number: '.length));

/** One piece as the translator gets it. */
export interface Piece {
  src: string;
  form: Form;
  /** The sentences about the text, without the text before. */
  context: string;
  before: string;
  entries: Entry[];
}

/**
 * Translates one piece with a back end: protects the terms, checks the result, and tries once more
 * after a hard failure. The second try also leaves out the text before, in case it caused the error.
 * When the first try changed a code span, the second try gets neutral names in place of the code
 * spans and puts them back afterwards (core 0.17.1): with the same text, PLaMo (temperature 0)
 * gave the same changed span again.
 *
 * When a number of the English text is missing in a result that passes the hard checks, the piece
 * is translated once more with the missing numbers in backticks, which are removed afterwards (core
 * 0.20.0; only for a language that writes numbers as English does). The result with fewer missing
 * numbers stays, so a false alarm does no harm. `onFirst` gets the first good result: it counts
 * when the second try comes too late, and a cancel during that try keeps it. Seen on
 * 2026-12-31: "5.3 seconds" became 「6.3秒」, with every context, and 「`5.3`秒」 with backticks.
 */
export async function translateChecked(
  backend: Pick<Backend, 'attempts' | 'translate'>,
  p: Piece,
  lang: LanguageProfile,
  to: string,
  signal?: AbortSignal,
  onCall: (t: Translation) => void = () => {},
  onFirst: (out: string) => void = () => {},
): Promise<{ out: string; hard: string[]; soft: string[] }> {
  const maxTokens = Math.min(2048, 96 + Math.ceil(p.src.length * 1.2));
  // Japanese terms go to the translator as code spans, so it copies them exactly.
  const guarded = protect(p.src, lang);
  type Result = { out: string; hard: string[]; soft: string[] };
  const run = async (f: Form | undefined, context: string, masked?: ReturnType<typeof maskCodeSpans>, numbers: string[] = []): Promise<Result> => {
    const text = protectNumbers(masked?.text ?? guarded.text, numbers);
    const c = await backend.translate({ text: text.text, from: 'en', to, context, glossary: p.entries, form: f, maxTokens, signal });
    onCall(c);
    const plain = unprotect(c.text, text.spans);
    let out = unprotect(masked ? unmaskCodeSpans(plain, masked.names) : plain, guarded.spans);
    if (p.form === 'plain') out = lang.finishPlain(out);
    return { out, ...check(p.src, out, p.entries, c.truncated, lang) };
  };
  let last: Result | undefined;
  // A failed hard check gets the next try that the back end offers.
  for (const [i, f] of backend.attempts(p.form).entries()) {
    signal?.throwIfAborted();
    const context = i === 0 ? contextWith(p.context, p.before) : p.context;
    const lost = last ? lostCodeSpans(last.hard) : [];
    const masked = lost.length ? maskCodeSpans(guarded.text, p.src.match(/`[^`\n]+`/g) ?? []) : undefined;
    last = await run(f, context, masked);
    if (last.hard.length > 0) continue;
    const missing = numbersMissing(last);
    if (missing.length === 0 || !lang.englishNumbers || protectNumbers(masked?.text ?? guarded.text, missing).spans.length === 0) return last;
    onFirst(last.out);
    try {
      const again = await run(f, context, masked, missing);
      return again.hard.length === 0 && numbersMissing(again).length < missing.length ? again : last;
    } catch {
      return last;
    }
  }
  if (!last) throw new Error('the back end offers no attempt');
  return last;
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
  /** A good translation while an optional second try runs. */
  first?: string;
  run: (signal: AbortSignal, onFirst: (out: string) => void) => Promise<PieceResult>;
  resolve: (r: PieceResult) => void;
  promise: Promise<PieceResult>;
}

export class Engine {
  private queue: Job[] = [];
  private inFlight = new Map<string, Job>();
  /** Pieces that run now; at most `backend.maxConcurrency`. */
  private running = 0;
  private seq = 0;
  /** The times of the calls of the last minute, for `Backend.backgroundPerMinute` (core 0.20.0). */
  private calls: number[] = [];
  private paceTimer: NodeJS.Timeout | undefined;
  /** The length of that minute; tests make it shorter. */
  paceWindowMs = 60_000;
  /** At most this many prefetch pieces wait in the queue; the oldest leave first. */
  maxPrefetchQueued = 300;
  /** Called after a new translation was stored (the parallel test of a second model). */
  onStored: ((key: string, context: string) => void) | undefined;
  /** The recent chat translations for the translation check (core 0.18.0). */
  recent: RecentStore | undefined;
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

  /** The translator in the token records: its kind and model, never its address. */
  private get engineName(): string {
    const s = this.backend.status() as { type?: unknown; model?: unknown };
    const name = [s.type, s.model].filter((v) => typeof v === 'string' && v !== '').join('/');
    return (name || this.backend.cacheId.split('|')[0]).slice(0, 120);
  }

  private key(p: Piece): string {
    return cacheKey({ src: p.src, dir: `en-${this.cfg.language}`, form: p.form, context: contextWith(p.context, p.before), glossary: p.entries, backend: this.backend.cacheId });
  }

  /** A long slot becomes several pieces; each later one has the piece before it as its text before. */
  private piecesOf(s: Slot, before: string, context: string, glossary: Entry[]): Piece[] {
    const parts = splitLong(s.src, this.cfg.maxPieceChars);
    return parts.map((src, i) => ({ src, form: s.form, context, before: i === 0 ? before : tail(parts[i - 1]), entries: select(glossary, src) }));
  }

  get queueLength(): number {
    return this.queue.length + this.running;
  }

  async translate(req: TranslateRequest): Promise<TranslateResult> {
    const t0 = Date.now();
    const session = req.session ?? '';
    const seq = ++this.seq;
    const lines = parse(req.text, this.lang.labelPunct);
    const placed = slotsWithBefore(lines, (s) => this.lang.isMostlyTarget(s), tail(req.before ?? ''));
    const all = placed.map((p) => p.slot);
    const glossary = glossaryFor([this.cfg.commonGlossary, this.cfg.userGlossary], req.cwd, this.lang.code, this.cfg.trustedProjects);
    const base = req.kind === 'document' ? this.lang.docContext : this.lang.chatContext;
    const context = glossary.context ? `${base} ${glossary.context}` : base;

    const results = new Map<Slot, Promise<string | undefined>>();
    const counts = { translated: 0, cached: 0, failed: 0, late: 0, skipped: 0 };
    const own: Job[] = [];
    const persist = req.store !== false;
    // A clear of the recent records while this request runs keeps it out of them (core 0.18.2).
    const generation = this.recent?.generation;
    // The outcome of each piece, for the recent records (core 0.18.0).
    const tracked = new Map<Slot, TrackedPiece[]>();
    let order = 0;
    for (const { slot: s, before } of placed) {
      if (this.lang.isMostlyTarget(s.src)) {
        counts.skipped++;
        results.set(s, Promise.resolve(s.src));
        continue;
      }
      const list: TrackedPiece[] = [];
      tracked.set(s, list);
      const pieces = this.piecesOf(s, before, context, glossary.entries).map((piece) => {
        const entry: TrackedPiece = { piece };
        list.push(entry);
        const p = piece.src;
        const key = this.key(piece);
        const meta = metaOf(s.form, req.kind ?? 'chat', piece.entries, piece.before);
        const hit = persist ? this.store.get(key, p, meta, this.lang.englishNumbers) : undefined;
        if (hit) {
          entry.r = { out: hit.out, cached: true, failed: false };
          return Promise.resolve<PieceResult>(entry.r);
        }
        // A piece that must not be stored never shares a job with one that is stored.
        const job = this.enqueue(persist ? key : `${key}|nostore`, seq, session, order++, (signal, onFirst) => this.translatePiece(piece, key, meta, signal, onFirst, req.purpose ?? 'other', persist), false, req.background === true);
        own.push(job);
        entry.job = job;
        return job.promise.then((r) => (entry.r = r));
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

    let stop = () => {};
    const stopped = new Promise<void>((r) => (stop = r));
    if (req.signal?.aborted) stop();
    else req.signal?.addEventListener('abort', stop, { once: true });
    const deadline = req.deadlineMs ?? 30_000;
    const done = new Map<Slot, string | undefined>();
    const settled = Promise.all([...results].map(([s, p]) => p.then((v) => void done.set(s, v))));
    let timer: NodeJS.Timeout | undefined;
    // The deadline counts from the arrival of the request.
    await Promise.race([settled, stopped, new Promise((r) => (timer = setTimeout(r, Math.max(0, deadline - (Date.now() - t0)))))]);
    clearTimeout(timer);
    req.signal?.removeEventListener('abort', stop);
    if (req.signal?.aborted) {
      // The caller is gone: its waiting pieces leave the queue, its running ones stop.
      for (const job of own) this.release(job);
      throw req.signal.reason;
    }
    // A piece whose optional second try still runs has a good translation already.
    for (const [s, list] of tracked) {
      if (done.has(s) || !list.every((e) => e.r?.out !== undefined || e.job?.first !== undefined)) continue;
      for (const e of list) e.r ??= { out: e.job?.first, cached: false, failed: false };
      done.set(s, list.map((e) => e.r!.out).join(this.lang.joiner));
      counts.translated++;
    }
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
    if (req.record && this.recent) {
      try {
        const rec = recordOf(lines, placed, tracked, done, status, session, req.cwd, (t) => this.lang.isMostlyTarget(t));
        this.recent.add(rec, generation);
        // Counts only (core 0.18.1): how many text blocks, and how many end with a question.
        this.store.countEvent('block');
        if (endsWithQuestion(rec.pieces.map((p) => p.src))) this.store.countEvent('block_question');
      } catch (e) {
        this.log(`recent record not kept: ${(e as Error).message}`);
      }
    }
    if (persist) this.store.request({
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
    const glossary = glossaryFor([this.cfg.commonGlossary, this.cfg.userGlossary], req.cwd, this.lang.code, this.cfg.trustedProjects);
    const context = glossary.context ? `${this.lang.chatContext} ${glossary.context}` : this.lang.chatContext;
    const result: PrefetchResult = { queued: 0, known: 0 };
    let order = 0;
    // The finished part is the beginning of the reply, so the text before each piece is the same here
    // as in the final request, and so are the keys.
    for (const { slot: s, before } of slotsWithBefore(parse(req.text, this.lang.labelPunct), (t) => this.lang.isMostlyTarget(t))) {
      if (this.lang.isMostlyTarget(s.src)) continue;
      for (const piece of this.piecesOf(s, before, context, glossary.entries)) {
        const p = piece.src;
        const key = this.key(piece);
        const shared = this.inFlight.get(key);
        if (shared) {
          // The chat wants a piece that is already queued (for example by a document): it leaves
          // the background, and it stays queued after the other caller stops waiting.
          shared.background = false;
          shared.prefetch = true;
          result.known++;
          continue;
        }
        const meta = metaOf(s.form, 'chat', piece.entries, piece.before);
        if (this.store.get(key, p, meta, this.lang.englishNumbers)) {
          result.known++;
          continue;
        }
        this.enqueue(key, seq, session, order++, (signal, onFirst) => this.translatePiece(piece, key, meta, signal, onFirst, req.purpose ?? 'other'), true, false);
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

  private enqueue(key: string, seq: number, session: string, order: number, run: Job['run'], prefetch: boolean, background: boolean): Job {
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
    if (this.queue[best].background) {
      // Only background work is left: it waits while the last minute was busy.
      const wait = this.backgroundWait();
      if (wait > 0) {
        clearTimeout(this.paceTimer);
        this.paceTimer = setTimeout(() => this.pump(), wait);
        this.paceTimer.unref();
        return undefined;
      }
    }
    return this.queue.splice(best, 1)[0];
  }

  /** Milliseconds until background work may start its next piece. */
  private backgroundWait(): number {
    const limit = this.backend.backgroundPerMinute;
    if (!limit) return 0;
    const now = Date.now();
    this.calls = this.calls.filter((at) => at > now - this.paceWindowMs);
    return this.calls.length < limit ? 0 : this.calls[this.calls.length - limit] + this.paceWindowMs - now + 1;
  }

  private noteCall(): void {
    if (!this.backend.backgroundPerMinute) return;
    this.calls.push(Date.now());
    // Chat replies alone never look at the list: keep it short here too.
    if (this.calls.length > 1000) this.calls = this.calls.slice(-500);
  }

  private pump(): void {
    while (this.running < Math.max(1, this.backend.maxConcurrency)) {
      const job = this.next();
      if (!job) return;
      this.running++;
      job.started = true;
      this.noteCall();
      job
        .run(job.controller.signal, (out) => (job.first = out))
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

  private async translatePiece(p: Piece, key: string, meta: TranslationMeta, signal: AbortSignal, onFirst: (out: string) => void, purpose: Purpose, persist = true): Promise<PieceResult> {
    let calls = 0;
    const r = await translateChecked(this.backend, p, this.lang, this.cfg.language, signal, (c) => {
      // The first call was noted at the start of the piece.
      if (++calls > 1) this.noteCall();
      try {
        this.store.tokens({ purpose, engine: this.engineName, inTokens: c.inTokens, outTokens: c.outTokens });
      } catch (e) {
        // The numbers are never worth a lost translation.
        this.log(`tokens not stored: ${(e as Error).message}`);
      }
    }, onFirst);
    if (r.hard.length === 0) {
      if (!persist) return { out: r.out, cached: false, failed: false };
      this.store.put(key, r.out, r.soft, p.src, { ...meta, core: VERSION, ...(numbersMissing(r).length ? { numbersTried: true } : {}) });
      try {
        this.onStored?.(key, p.context);
      } catch (e) {
        this.log(`parallel test: ${(e as Error).message}`);
      }
      return { out: r.out, cached: false, failed: false };
    }
    // The failure table (local SQLite) keeps the details; the log keeps only the kinds of failure,
    // because a code span or a span of the target language is text of the reply.
    if (persist) this.store.failure(p.src, r.out, r.hard);
    this.log(`check failed: ${[...new Set(r.hard.map((h) => h.split(':')[0]))].join('; ')}`);
    return { cached: false, failed: true };
  }
}

/** The last piece with letters ends with a question mark (after closing marks such as ** or a quote). */
export function endsWithQuestion(pieces: string[]): boolean {
  const last = [...pieces].reverse().find((p) => /[A-Za-z]/.test(p));
  return last !== undefined && /\?[\s*_"'”’)\]]*$/.test(last);
}

/** A piece of a request and, once it is settled, its outcome. */
interface TrackedPiece {
  piece: Piece;
  job?: Job;
  r?: PieceResult;
}

/**
 * The record of a chat translation as the relay got it (core 0.18.0, DESIGN-translation-check.md
 * section 5.1), made after the render from the final slots: a slot that stayed English counts all
 * its pieces as not shown, and a request that returned the English text counts every piece so.
 */
export function recordOf(
  lines: Line[],
  placed: Array<{ slot: Slot; before: string }>,
  tracked: Map<Slot, TrackedPiece[]>,
  done: Map<Slot, string | undefined>,
  status: Status,
  session: string,
  cwd: string | undefined,
  isTarget: (text: string) => boolean,
): Omit<RecentRecord, 'id' | 'at'> {
  const beforeOf = new Map(placed.map((p) => [p.slot, p.before]));
  const english = status === 'unavailable' || status === 'skipped';
  const pieces: RecentPiece[] = [];
  const add = (p: Omit<RecentPiece, 'id'>) => pieces.push({ id: `p${pieces.length + 1}`, ...p });
  for (const line of lines) {
    const role = roleOf(line);
    for (const part of line) {
      if (typeof part === 'string') continue;
      if (isTarget(part.src)) {
        add({ src: part.src, before: beforeOf.get(part) ?? '', form: part.form, role, out: part.src, status: 'skipped' });
        continue;
      }
      const shown = !english && done.has(part) && done.get(part) !== undefined;
      for (const t of tracked.get(part) ?? []) {
        const r = t.r;
        let st: PieceStatus;
        if (shown) st = r?.cached ? 'cached' : 'translated';
        else if (r?.out !== undefined) st = 'not-shown';
        else if (r?.failed) st = 'failed';
        else st = 'late';
        add({ src: t.piece.src, before: t.piece.before, form: part.form, role, out: shown && r?.out !== undefined ? r.out : t.piece.src, status: st });
      }
    }
  }
  return { session, folder: folderLabel(cwd), status, pieces };
}
