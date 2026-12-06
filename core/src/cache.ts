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

export class Store {
  private db: DatabaseSync;

  constructor(dataDir: string, file = 'core.sqlite') {
    if (dataDir !== ':memory:') mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(dataDir === ':memory:' ? ':memory:' : join(dataDir, file));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS translation (
        key TEXT PRIMARY KEY, out TEXT NOT NULL, soft TEXT NOT NULL,
        created INTEGER NOT NULL, used INTEGER NOT NULL, hits INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS request (
        at INTEGER NOT NULL, session TEXT, chars INTEGER, blocks INTEGER, cached INTEGER,
        translated INTEGER, failed INTEGER, late INTEGER, skipped INTEGER, soft INTEGER,
        wait_ms INTEGER, status TEXT);
      CREATE TABLE IF NOT EXISTS failure (
        at INTEGER NOT NULL, src TEXT, out TEXT, reasons TEXT);
      CREATE INDEX IF NOT EXISTS translation_used ON translation (used);
      CREATE INDEX IF NOT EXISTS request_at ON request (at);
      CREATE INDEX IF NOT EXISTS failure_at ON failure (at);
    `);
  }

  get(key: string): { out: string; soft: string[] } | undefined {
    const row = this.db.prepare('SELECT out, soft FROM translation WHERE key = ?').get(key) as
      | { out: string; soft: string }
      | undefined;
    if (!row) return undefined;
    this.db.prepare('UPDATE translation SET used = ?, hits = hits + 1 WHERE key = ?').run(Date.now(), key);
    return { out: row.out, soft: JSON.parse(row.soft) };
  }

  put(key: string, out: string, soft: string[]): void {
    const now = Date.now();
    this.db
      .prepare('INSERT OR REPLACE INTO translation (key, out, soft, created, used, hits) VALUES (?, ?, ?, ?, ?, 0)')
      .run(key, out, JSON.stringify(soft), now, now);
  }

  failure(src: string, out: string, reasons: string[]): void {
    this.db.prepare('INSERT INTO failure (at, src, out, reasons) VALUES (?, ?, ?, ?)').run(Date.now(), src, out, JSON.stringify(reasons));
  }

  request(s: RequestStats): void {
    this.db
      .prepare('INSERT INTO request VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(Date.now(), s.session, s.chars, s.blocks, s.cached, s.translated, s.failed, s.late, s.skipped, s.softWarnings, s.waitMs, s.status);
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
   * leave first), the newest 2000 failed checks, and request statistics of the last 365 days.
   */
  trim(maxEntries: number): { translations: number; failures: number; requests: number } {
    const n = (this.db.prepare('SELECT COUNT(*) AS n FROM translation').get() as { n: number }).n;
    const translations =
      n > maxEntries
        ? Number(this.db.prepare('DELETE FROM translation WHERE key IN (SELECT key FROM translation ORDER BY used ASC LIMIT ?)').run(n - maxEntries).changes)
        : 0;
    const failures = Number(this.db.prepare('DELETE FROM failure WHERE rowid NOT IN (SELECT rowid FROM failure ORDER BY at DESC LIMIT 2000)').run().changes);
    const requests = Number(this.db.prepare('DELETE FROM request WHERE at < ?').run(Date.now() - 365 * 24 * 60 * 60_000).changes);
    return { translations, failures, requests };
  }

  /** Removes every stored translation and failed check: the tables that hold reply text. */
  clear(): { translations: number; failures: number } {
    // The rows hold reply text: overwrite the freed pages, then empty the write-ahead log and
    // shrink the file, so the text does not stay on disk (review after step 4).
    this.db.exec('PRAGMA secure_delete = ON');
    const translations = Number(this.db.prepare('DELETE FROM translation').run().changes);
    const failures = Number(this.db.prepare('DELETE FROM failure').run().changes);
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    this.db.exec('VACUUM');
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return { translations, failures };
  }

  close(): void {
    this.db.close();
  }
}
