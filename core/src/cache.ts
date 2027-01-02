// The cache and the statistics live in one SQLite file in the data folder. The file holds
// reply text, so it never leaves the PC.

import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface CacheKeyParts {
  src: string;
  /** Source and target language, for example 'en-ja'. */
  dir: string;
  form: string;
  context: string;
  glossary: Array<{ en: string; target: string }>;
  /** The back end, its model and its prompt version (`Backend.cacheId`). */
  backend: string;
}

export function cacheKey(p: CacheKeyParts): string {
  return createHash('sha256')
    .update(JSON.stringify([p.src, p.dir, p.form, p.context, p.glossary.map((e) => [e.en, e.target]), p.backend]))
    .digest('hex');
}

/** How a translation was made, for the analysis of mistranslations (core 0.16.0). No project. */
export interface TranslationMeta {
  form: string;
  kind: 'chat' | 'document';
  /** The dictionary entries that the translator got. */
  entries: Array<{ en: string; target: string }>;
  /** The text before, which the translator got for reference (core 0.17.0). */
  before?: string;
  /** The core that made the translation; missing in an older row that a hit filled. */
  core?: string;
  /** Made by a core that has the second try for missing numbers (core 0.22.1). */
  numbersTried?: boolean;
}

export interface RequestStats {
  session: string;
  chars: number;
  blocks: number;
  cached: number;
  translated: number;
  failed: number;
  late: number;
  skipped: number;
  softWarnings: number;
  waitMs: number;
  status: string;
}

/** What a call of the translator or of Claude was for (core 0.20.0). */
export type Purpose = 'chat' | 'question' | 'document' | 'check' | 'other';

export interface TokenUse {
  purpose: Purpose;
  /** The translator (`type/model`) or `claude-code/<model>`; never a server address. */
  engine: string;
  /** Undefined: the server told no numbers. */
  inTokens?: number;
  outTokens?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** Tokens of one purpose; `unknown`: counted by a core before 0.20.0. */
export interface PurposeTotals {
  purpose: Purpose | 'unknown';
  /** True: Claude (a translation check); false: the translator. */
  claude: boolean;
  calls: number;
  in_tokens: number;
  out_tokens: number;
  cache_read: number;
  cache_write: number;
  uncounted: number;
}

export interface TokenSummary {
  today: PurposeTotals[];
  last_7_days: PurposeTotals[];
  last_30_days: PurposeTotals[];
}

const CLAUDE_ENGINE = 'claude-code/';

export interface UsageTotals {
  /** Days with at least one call. */
  days: number;
  calls: number;
  in_tokens: number;
  out_tokens: number;
  uncounted: number;
}

/** YYYY-MM-DD in local time. */
const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** The first of the last `days` local days, today included. */
const firstDay = (now: Date, days: number) => localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1));

export class Store {
  private db: DatabaseSync;
  /** New translations since the last `trim`; the core looks at it (core 0.20.0). */
  puts = 0;
  /** After `clear`: cleared text may still be in the write-ahead log, because another program was reading. */
  clearPending = false;

  constructor(dataDir: string, file = 'core.sqlite') {
    if (dataDir !== ':memory:') mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(dataDir === ':memory:' ? ':memory:' : join(dataDir, file));
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS translation (
        key TEXT PRIMARY KEY, out TEXT NOT NULL, soft TEXT NOT NULL,
        created INTEGER NOT NULL, used INTEGER NOT NULL, hits INTEGER NOT NULL DEFAULT 0, src TEXT, meta TEXT);
      CREATE TABLE IF NOT EXISTS request (
        at INTEGER NOT NULL, session TEXT, chars INTEGER, blocks INTEGER, cached INTEGER,
        translated INTEGER, failed INTEGER, late INTEGER, skipped INTEGER, soft INTEGER,
        wait_ms INTEGER, status TEXT);
      CREATE TABLE IF NOT EXISTS failure (
        at INTEGER NOT NULL, src TEXT, out TEXT, reasons TEXT);
      CREATE TABLE IF NOT EXISTS usage (
        day TEXT NOT NULL, backend TEXT NOT NULL, calls INTEGER NOT NULL, in_tokens INTEGER NOT NULL,
        out_tokens INTEGER NOT NULL, uncounted INTEGER NOT NULL, PRIMARY KEY (day, backend));
      CREATE TABLE IF NOT EXISTS token_use (
        day TEXT NOT NULL, purpose TEXT NOT NULL, engine TEXT NOT NULL, calls INTEGER NOT NULL,
        in_tokens INTEGER NOT NULL, out_tokens INTEGER NOT NULL, cache_read INTEGER NOT NULL,
        cache_write INTEGER NOT NULL, uncounted INTEGER NOT NULL, PRIMARY KEY (day, purpose, engine));
      CREATE TABLE IF NOT EXISTS event (
        day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, kind));
      CREATE TABLE IF NOT EXISTS shadow (
        key TEXT PRIMARY KEY, at INTEGER NOT NULL, context TEXT, done INTEGER, out TEXT,
        hard TEXT, soft TEXT, ms INTEGER);
      CREATE INDEX IF NOT EXISTS translation_used ON translation (used);
      CREATE INDEX IF NOT EXISTS request_at ON request (at);
      CREATE INDEX IF NOT EXISTS failure_at ON failure (at);
    `);
    // The English text beside its translation (core 0.15.0), so that mistranslations can be
    // analysed later, and how it was made (core 0.16.0). Null in rows of an older core until a
    // hit fills them (`get`).
    const columns = this.db.prepare('PRAGMA table_info(translation)').all() as Array<{ name: string }>;
    for (const name of ['src', 'meta']) {
      if (!columns.some((c) => c.name === name)) this.db.exec(`ALTER TABLE translation ADD COLUMN ${name} TEXT`);
    }
  }

  /**
   * A hit also fills `src` and `meta` of a row that an older core wrote. This is exact: the key is
   * a hash of the English text, the form, the context and the entries. The version of the core
   * that made the row is unknown, so `meta` must not name one here.
   *
   * `numbers`: a row that lacks a number of the English text counts only when its core had the
   * second try for it (core 0.22.1). Seen on 2027-01-02: "5.3 seconds" stayed 「6.3秒」, because the
   * row was older than the second try.
   */
  get(key: string, src?: string, meta?: Omit<TranslationMeta, 'core'>, numbers = false): { out: string; soft: string[] } | undefined {
    const row = this.db.prepare('SELECT out, soft, meta FROM translation WHERE key = ?').get(key) as
      | { out: string; soft: string; meta: string | null }
      | undefined;
    if (!row) return undefined;
    if (numbers && (JSON.parse(row.soft) as string[]).some((s) => s.startsWith('number: ')) && !(JSON.parse(row.meta ?? '{}') as TranslationMeta).numbersTried) return undefined;
    this.db
      .prepare('UPDATE translation SET used = ?, hits = hits + 1, src = COALESCE(src, ?), meta = COALESCE(meta, ?) WHERE key = ?')
      .run(Date.now(), src ?? null, meta ? JSON.stringify(meta) : null, key);
    return { out: row.out, soft: JSON.parse(row.soft) };
  }

  put(key: string, out: string, soft: string[], src?: string, meta?: TranslationMeta): void {
    const now = Date.now();
    this.puts++;
    this.db
      .prepare('INSERT OR REPLACE INTO translation (key, out, soft, created, used, hits, src, meta) VALUES (?, ?, ?, ?, ?, 0, ?, ?)')
      .run(key, out, JSON.stringify(soft), now, now, src ?? null, meta ? JSON.stringify(meta) : null);
  }

  /**
   * The parallel test of a second model (core 0.17.0, `shadow.ts`): notes a translation that the
   * second model shall make too. `context`: the sentences about the text, without the text before.
   */
  shadowAdd(key: string, context: string, maxPending: number): void {
    this.db
      .prepare('INSERT OR IGNORE INTO shadow (key, at, context) SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM shadow WHERE done IS NULL) < ?')
      .run(key, Date.now(), context, maxPending);
  }

  /** The oldest translation that still waits for the second model. */
  shadowNext(): { key: string; context: string; src: string; meta: TranslationMeta } | undefined {
    const row = this.db
      .prepare('SELECT s.key, s.context, t.src, t.meta FROM shadow s JOIN translation t ON t.key = s.key WHERE s.done IS NULL AND t.src IS NOT NULL AND t.meta IS NOT NULL ORDER BY s.at, s.rowid LIMIT 1')
      .get() as { key: string; context: string; src: string; meta: string } | undefined;
    return row && { ...row, meta: JSON.parse(row.meta) };
  }

  /** Stores the result; nothing when the user cleared the translations meanwhile. */
  shadowDone(key: string, r: { out: string; hard: string[]; soft: string[]; ms: number }): void {
    this.db
      .prepare('UPDATE shadow SET done = ?, context = NULL, out = ?, hard = ?, soft = ?, ms = ? WHERE key = ?')
      .run(Date.now(), r.out, JSON.stringify(r.hard), JSON.stringify(r.soft), Math.round(r.ms), key);
  }

  /** Numbers of the parallel test, without text. */
  shadowSummary(): { pending: number; done: number; identical: number; failed_checks: number; average_ms: number | null } {
    return {
      ...(this.db
        .prepare(
          `SELECT COALESCE(SUM(s.done IS NULL), 0) AS pending, COUNT(s.done) AS done, COALESCE(SUM(s.out = t.out), 0) AS identical,
                  COALESCE(SUM(s.hard <> '[]'), 0) AS failed_checks, CAST(ROUND(AVG(s.ms)) AS INTEGER) AS average_ms
             FROM shadow s JOIN translation t ON t.key = s.key`,
        )
        .get() as { pending: number; done: number; identical: number; failed_checks: number; average_ms: number | null }),
    };
  }

  failure(src: string, out: string, reasons: string[]): void {
    this.db.prepare('INSERT INTO failure (at, src, out, reasons) VALUES (?, ?, ?, ?)').run(Date.now(), src, out, JSON.stringify(reasons));
  }

  request(s: RequestStats): void {
    this.db
      .prepare('INSERT INTO request VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(Date.now(), s.session, s.chars, s.blocks, s.cached, s.translated, s.failed, s.late, s.skipped, s.softWarnings, s.waitMs, s.status);
  }

  /**
   * Counts one call (core 0.16.3; by purpose since 0.20.0), so that the cost of a cloud service can
   * be estimated. Every finished call counts, also one whose result a check refused; a cancelled
   * one does not. `uncounted`: calls for which the server told no token numbers.
   *
   * The table `usage` of older cores stays as it is and is only read: an older core still finds it,
   * and nothing is counted twice, because each core writes to one table only.
   */
  tokens(u: TokenUse, at = new Date()): void {
    const ok = Number.isFinite(u.inTokens) && Number.isFinite(u.outTokens);
    const n = (v: number | undefined) => (ok && Number.isFinite(v) ? v! : 0);
    this.db
      .prepare(
        `INSERT INTO token_use VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?) ON CONFLICT (day, purpose, engine) DO UPDATE SET calls = calls + 1,
           in_tokens = in_tokens + excluded.in_tokens, out_tokens = out_tokens + excluded.out_tokens,
           cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write, uncounted = uncounted + excluded.uncounted`,
      )
      .run(localDay(at), u.purpose, u.engine, n(u.inTokens), n(u.outTokens), n(u.cacheRead), n(u.cacheWrite), ok ? 0 : 1);
  }

  /** Token numbers of the translator (not of Claude), today and in the last 30 days (local days, today included). */
  usageSummary(now = new Date()): { today: UsageTotals; last_30_days: UsageTotals } {
    const since = (days: number) =>
      this.db
        .prepare(
          `SELECT COUNT(DISTINCT day) AS days, COALESCE(SUM(calls), 0) AS calls, COALESCE(SUM(in_tokens), 0) AS in_tokens,
                  COALESCE(SUM(out_tokens), 0) AS out_tokens, COALESCE(SUM(uncounted), 0) AS uncounted
             FROM (SELECT day, calls, in_tokens, out_tokens, uncounted FROM usage
                   UNION ALL SELECT day, calls, in_tokens, out_tokens, uncounted FROM token_use WHERE engine NOT LIKE '${CLAUDE_ENGINE}%')
            WHERE day >= ?`,
        )
        .get(firstDay(now, days)) as unknown as UsageTotals;
    return { today: { ...since(1) }, last_30_days: { ...since(30) } };
  }

  /** Token numbers by purpose (core 0.20.0): today, the last 7 and the last 30 days. */
  tokenSummary(now = new Date()): TokenSummary {
    const since = (days: number) =>
      (
        this.db
          .prepare(
            `SELECT purpose, claude, SUM(calls) AS calls, SUM(in_tokens) AS in_tokens, SUM(out_tokens) AS out_tokens,
                    SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write, SUM(uncounted) AS uncounted
               FROM (SELECT day, purpose, engine LIKE '${CLAUDE_ENGINE}%' AS claude, calls, in_tokens, out_tokens, cache_read, cache_write, uncounted FROM token_use
                     UNION ALL SELECT day, 'unknown', 0, calls, in_tokens, out_tokens, 0, 0, uncounted FROM usage)
              WHERE day >= ? GROUP BY purpose, claude ORDER BY SUM(in_tokens + out_tokens) DESC, purpose`,
          )
          .all(firstDay(now, days)) as unknown as Array<Omit<PurposeTotals, 'claude'> & { claude: number }>
      ).map((r) => ({ ...r, claude: r.claude === 1 }));
    return { today: since(1), last_7_days: since(7), last_30_days: since(30) };
  }

  /**
   * Counts an event per local day (core 0.18.1): text blocks of chat replies, those that end with a
   * question, question cards, translation checks and where their findings sit. Numbers only, so
   * that the user can paste them with the diagnostics (PROPOSAL-check-ux.md, measure first).
   */
  countEvent(kind: string, n = 1, at = new Date()): void {
    if (n <= 0) return;
    this.db.prepare('INSERT INTO event VALUES (?, ?, ?) ON CONFLICT (day, kind) DO UPDATE SET n = n + excluded.n').run(localDay(at), kind, n);
  }

  /** Several counts that belong together (one report of the plugin): all of them or none. */
  countEvents(counts: Record<string, number>, at = new Date()): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [kind, n] of Object.entries(counts)) this.countEvent(kind, n, at);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** The events of today, of the last 7 and of the last 30 days, by kind. */
  eventSummary(now = new Date()): { today: Record<string, number>; last_7_days: Record<string, number>; last_30_days: Record<string, number>; days: number } {
    const since = (days: number) => {
      const from = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1));
      const rows = this.db.prepare('SELECT kind, SUM(n) AS n FROM event WHERE day >= ? GROUP BY kind ORDER BY kind').all(from) as Array<{ kind: string; n: number }>;
      return Object.fromEntries(rows.map((r) => [r.kind, Number(r.n)]));
    };
    const from30 = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29));
    const days = (this.db.prepare('SELECT COUNT(DISTINCT day) AS d FROM event WHERE day >= ?').get(from30) as { d: number }).d;
    return { today: since(1), last_7_days: since(7), last_30_days: since(30), days: Number(days) };
  }

  /** Totals since a time, for the gate of phase 1. No text. */
  summary(sinceMs: number): Record<string, unknown> {
    const totals = this.db
      .prepare(
        `SELECT COUNT(*) AS requests, SUM(chars) AS chars, SUM(blocks) AS blocks, SUM(cached) AS cached,
                SUM(translated) AS translated, SUM(failed) AS failed, SUM(late) AS late, SUM(skipped) AS skipped,
                SUM(soft) AS soft_warnings
           FROM request WHERE at >= ?`,
      )
      .get(sinceMs) as Record<string, unknown>;
    const waits = (this.db.prepare('SELECT wait_ms FROM request WHERE at >= ? ORDER BY wait_ms').all(sinceMs) as Array<{ wait_ms: number }>).map(
      (r) => r.wait_ms,
    );
    const pick = (q: number) => (waits.length ? waits[Math.min(waits.length - 1, Math.floor(q * waits.length))] : null);
    const byStatus = this.db.prepare('SELECT status, COUNT(*) AS n FROM request WHERE at >= ? GROUP BY status').all(sinceMs);
    return { ...totals, wait_ms: { p50: pick(0.5), p90: pick(0.9), max: waits.at(-1) ?? null }, by_status: byStatus };
  }

  /**
   * Keeps the stores small (step 2): at most `maxEntries` translations (the ones used longest ago
   * leave first), the newest 2000 failed checks, and the statistics of the last 365 days
   * (requests, tokens, events).
   */
  trim(maxEntries: number): { translations: number; failures: number; requests: number } {
    this.puts = 0;
    const n = (this.db.prepare('SELECT COUNT(*) AS n FROM translation').get() as { n: number }).n;
    const translations =
      n > maxEntries
        ? Number(this.db.prepare('DELETE FROM translation WHERE key IN (SELECT key FROM translation ORDER BY used ASC LIMIT ?)').run(n - maxEntries).changes)
        : 0;
    this.db.prepare('DELETE FROM shadow WHERE key NOT IN (SELECT key FROM translation)').run();
    const failures = Number(this.db.prepare('DELETE FROM failure WHERE rowid NOT IN (SELECT rowid FROM failure ORDER BY at DESC LIMIT 2000)').run().changes);
    const requests = Number(this.db.prepare('DELETE FROM request WHERE at < ?').run(Date.now() - 365 * 24 * 60 * 60_000).changes);
    const oldest = localDay(new Date(Date.now() - 365 * 24 * 60 * 60_000));
    this.db.prepare('DELETE FROM usage WHERE day < ?').run(oldest);
    this.db.prepare('DELETE FROM token_use WHERE day < ?').run(oldest);
    this.db.prepare('DELETE FROM event WHERE day < ?').run(oldest);
    return { translations, failures, requests };
  }

  /** Removes every stored translation and failed check: the tables that hold reply text. */
  clear(): { translations: number; failures: number } {
    // The rows hold reply text: overwrite the freed pages, then empty the write-ahead log and
    // shrink the file, so the text does not stay on disk (review after step 4).
    this.db.exec('PRAGMA secure_delete = ON');
    const translations = Number(this.db.prepare('DELETE FROM translation').run().changes);
    const failures = Number(this.db.prepare('DELETE FROM failure').run().changes);
    this.db.prepare('DELETE FROM shadow').run();
    this.finishClear();
    return { translations, failures };
  }

  /**
   * Shrinks the file and empties the write-ahead log after `clear`. Another connection that reads
   * (the export tool) blocks that: then the core tries again later. True: no cleared text is left.
   */
  finishClear(): boolean {
    const emptied = () => (this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number }).busy === 0;
    this.clearPending = true;
    // A short wait: this runs in the core's only thread.
    this.db.exec('PRAGMA busy_timeout = 200');
    try {
      emptied();
      this.db.exec('VACUUM');
      if (emptied()) this.clearPending = false;
    } catch {
      // Locked: the next attempt follows.
    } finally {
      this.db.exec('PRAGMA busy_timeout = 5000');
    }
    return !this.clearPending;
  }

  close(): void {
    this.db.close();
  }
}
