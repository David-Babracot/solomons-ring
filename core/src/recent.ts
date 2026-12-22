// Recent chat translations in memory (core 0.18.0, DESIGN-translation-check.md version 3, section
// 5.1): the pieces that the core gave to the relay, so that the panel can let the user check one.
// Memory only: nothing is written to disk, a core restart drops everything, and `/cache/clear`
// empties it. Every reader needs the core token (`app.ts`).

import { randomBytes } from 'node:crypto';
import type { Form } from './markdown.ts';

/**
 * `translated`, `cached`: the translation reached the relay. `late`: not ready at the deadline.
 * `failed`: the checks refused it. `not-shown`: translated, but the slot or the whole request
 * stayed English. `skipped`: already in the target language.
 */
export type PieceStatus = 'translated' | 'cached' | 'late' | 'failed' | 'not-shown' | 'skipped';
export type Role = 'prose' | 'heading' | 'list' | 'quote' | 'table';

export interface RecentPiece {
  id: string;
  src: string;
  before: string;
  form: Form;
  role: Role;
  /** The text that the relay got for this piece (the English source when it stayed English). */
  out: string;
  status: PieceStatus;
}

export interface RecentRecord {
  id: string;
  at: number;
  session: string;
  /** The last part of the working folder: a label for the panel, never a full path. */
  folder: string;
  status: string;
  pieces: RecentPiece[];
}

export interface RecentSummary {
  id: string;
  at: number;
  session: string;
  folder: string;
  status: string;
  pieces: number;
  /** Pieces whose translation reached the relay. */
  shown: number;
  /** The start of the first shown translation (80 characters), else of the English. */
  first: string;
}

export interface RecentLimits {
  maxRecords: number;
  maxChars: number;
  perSession: number;
  ttlMs: number;
}

export const RECENT_LIMITS: RecentLimits = { maxRecords: 50, maxChars: 300_000, perSession: 20, ttlMs: 2 * 60 * 60 * 1000 };

const charsOf = (r: Pick<RecentRecord, 'pieces'>) => r.pieces.reduce((n, p) => n + p.src.length + p.out.length + p.before.length, 0);

/** The last part of a folder path, for a label. */
export function folderLabel(cwd: string | undefined): string {
  if (!cwd) return '';
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

export class RecentStore {
  private records: Array<RecentRecord & { chars: number }> = [];
  private limits: RecentLimits;
  private now: () => number;
  /** Counts the clears: a request that began before one must not bring its text back (core 0.18.2). */
  private clears = 0;

  constructor(limits: Partial<RecentLimits> = {}, now: () => number = Date.now) {
    this.limits = { ...RECENT_LIMITS, ...limits };
    this.now = now;
  }

  get size(): number {
    this.expire();
    return this.records.length;
  }

  /** A request takes this when it begins and gives it to `add` when it ends. */
  get generation(): number {
    return this.clears;
  }

  /**
   * Keeps a record. A record that alone is larger than the limit is not kept at all (whole
   * records only, so that a check never sees half a reply). The oldest records leave first.
   * `generation`: the one at the start of the request; after a clear the record is not kept.
   */
  add(r: Omit<RecentRecord, 'id' | 'at'>, generation = this.clears): string | undefined {
    if (generation !== this.clears) return undefined;
    this.expire();
    const chars = charsOf(r);
    if (chars > this.limits.maxChars || r.pieces.length === 0) return undefined;
    const rec = { ...r, id: randomBytes(6).toString('hex'), at: this.now(), chars };
    this.records.push(rec);
    const inSession = this.records.filter((x) => x.session === rec.session);
    for (const old of inSession.slice(0, Math.max(0, inSession.length - this.limits.perSession))) this.remove(old.id);
    let total = this.records.reduce((n, x) => n + x.chars, 0);
    while (this.records.length > this.limits.maxRecords || total > this.limits.maxChars) {
      total -= this.records[0].chars;
      this.records.shift();
    }
    return rec.id;
  }

  /** The newest first, without the texts except the start of the first shown piece. */
  list(): RecentSummary[] {
    this.expire();
    return [...this.records].reverse().map((r) => {
      const shown = r.pieces.filter((p) => p.status === 'translated' || p.status === 'cached');
      // The translation that the user read, so that a user who reads no English finds the reply
      // (UX review of 2026-12-22); the English only when nothing was shown translated.
      const first = shown[0]?.out ?? r.pieces[0].src;
      return { id: r.id, at: r.at, session: r.session, folder: r.folder, status: r.status, pieces: r.pieces.length, shown: shown.length, first: first.slice(0, 80) };
    });
  }

  get(id: string): RecentRecord | undefined {
    this.expire();
    const r = this.records.find((x) => x.id === id);
    if (!r) return undefined;
    const { chars: _chars, ...rest } = r;
    return rest;
  }

  clear(): number {
    const n = this.records.length;
    this.records = [];
    this.clears++;
    return n;
  }

  private remove(id: string): void {
    this.records = this.records.filter((x) => x.id !== id);
  }

  private expire(): void {
    const limit = this.now() - this.limits.ttlMs;
    this.records = this.records.filter((x) => x.at >= limit);
  }
}
