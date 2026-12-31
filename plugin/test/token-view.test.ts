// The section "Tokens" of the panel: the rows and the total, without Orca.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PERIODS, tokenRows, tokenState } from '../panel/token-view.ts';

const row = (purpose: string, claude: boolean, n: number, more = {}) => ({ purpose, claude, calls: n, in_tokens: n * 10, out_tokens: n, cache_read: 0, cache_write: 0, uncounted: 0, ...more });

test('tokens: a fixed order, the total without Claude, and the refusals of the period', () => {
  const s = tokenState({
    token_use: { today: [row('unknown', false, 5), row('check', true, 2, { cache_read: 900, uncounted: 1 }), row('chat', false, 1), { purpose: 'private text', calls: 1 }, row('check', false, 1, { in_tokens: 'x' })], last_7_days: [], last_30_days: 'x' },
    events: { today: { rate_limit: 4 }, last_7_days: {} },
  })!;
  const v = tokenRows(s, 'today');
  assert.deepEqual(v.rows.map((r) => [r.purpose, r.claude]), [['chat', false], ['check', false], ['check', true], ['unknown', false]]);
  assert.deepEqual([v.total, v.uncounted, v.rateLimited], [{ calls: 7, input: 60, output: 7 }, 1, 4]);
  assert.deepEqual(tokenRows(s, 'last_7_days'), { rows: [], total: { calls: 0, input: 0, output: 0 }, uncounted: 0, rateLimited: 0 });
  assert.deepEqual(tokenRows(s, 'last_30_days').rows, []);
  // No core, or a core before 0.20.0.
  for (const h of [undefined, {}, { tokens: {} }, { token_use: null }]) assert.equal(tokenState(h), null);
});

test('tokens: both languages have every text of the section', () => {
  const keys = ['title', 'note', 'none', 'unavailable', 'line', 'cache', 'total', 'uncounted', 'rateLimited', 'purpose.claude', ...PERIODS.map((p) => `period.${p}`), ...['chat', 'question', 'document', 'check', 'other', 'unknown'].map((p) => `purpose.${p}`)];
  const read = (code: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../locales/${code}.json`, import.meta.url)), 'utf8'));
  const [en, ja] = [read('en'), read('ja')];
  const holes = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join();
  for (const k of keys) {
    assert.ok(en[`tokens.${k}`] && ja[`tokens.${k}`], k);
    assert.equal(holes(en[`tokens.${k}`]), holes(ja[`tokens.${k}`]), k);
  }
});
