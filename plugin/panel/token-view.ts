// The section "Tokens" of the panel (plugin 0.9.0): what the core counted by purpose, as rows to
// draw. Apart from the drawing, so that it is tested without Orca. Numbers only, no prices.

import type { TokenPurpose, TokenRow, TokenState } from '../protocol.ts';

export const PERIODS = ['today', 'last_7_days', 'last_30_days'] as const;
export type Period = (typeof PERIODS)[number];

const PURPOSES: TokenPurpose[] = ['chat', 'question', 'document', 'check', 'other', 'unknown'];
const COUNTS = ['calls', 'in_tokens', 'out_tokens', 'cache_read', 'cache_write', 'uncounted'] as const;

/** The token part of the core's health answer; null for a core that does not count by purpose. */
export function tokenState(health: unknown): TokenState | null {
  const h = health as { token_use?: Record<string, unknown>; events?: Record<string, Record<string, unknown>> } | undefined;
  if (typeof h?.token_use !== 'object' || h.token_use === null) return null;
  const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  const rowsOf = (period: Period): TokenRow[] => {
    const list = h.token_use?.[period];
    if (!Array.isArray(list)) return [];
    return list
      .filter((r) => PURPOSES.includes(r?.purpose))
      .map((r) => ({ purpose: r.purpose, claude: r.claude === true, ...(Object.fromEntries(COUNTS.map((k) => [k, count(r[k])])) as Omit<TokenRow, 'purpose' | 'claude'>) }));
  };
  const of = (period: Period) => ({ rows: rowsOf(period), rateLimited: count(h.events?.[period]?.rate_limit) });
  return { today: of('today'), last_7_days: of('last_7_days'), last_30_days: of('last_30_days') };
}

/** The rows in a fixed order (so they do not jump), and the total of the translator without Claude. */
export function tokenRows(s: TokenState, period: Period): { rows: TokenRow[]; total: { calls: number; input: number; output: number }; uncounted: number; rateLimited: number } {
  const { rows, rateLimited } = s[period];
  const order = (r: TokenRow) => PURPOSES.indexOf(r.purpose) * 2 + (r.claude ? 1 : 0);
  const translator = rows.filter((r) => !r.claude);
  const sum = (list: TokenRow[], k: (typeof COUNTS)[number]) => list.reduce((n, r) => n + r[k], 0);
  return {
    rows: [...rows].sort((a, b) => order(a) - order(b)),
    total: { calls: sum(translator, 'calls'), input: sum(translator, 'in_tokens'), output: sum(translator, 'out_tokens') },
    uncounted: sum(rows, 'uncounted'),
    rateLimited,
  };
}
