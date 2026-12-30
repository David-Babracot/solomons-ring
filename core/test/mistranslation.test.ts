// Errors found in the analysis of past translations (2026-12-15), core 0.15.0.

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { Backend } from '../src/backends/backend.ts';
import { Store } from '../src/cache.ts';
import { check, protect, unprotect } from '../src/checks.ts';
import { CORE_DIR, loadConfig } from '../src/config.ts';
import { glossaryFor, select } from '../src/glossary.ts';
import { generic } from '../src/languages/generic.ts';
import { ja, japaneseSpans } from '../src/languages/ja.ts';
import { Engine } from '../src/translate.ts';
import { VERSION } from '../src/version.ts';

const hard = (src: string, out: string) => check(src, out, [], false, ja).hard;

test('a closed Japanese quote is protected as one unit', () => {
  const src = 'It draws 「リアルタイムで」 and 「言い直すと、その場で図も直る」 from chat.';
  const p = protect(src, ja);
  assert.equal(p.text, 'It draws `「リアルタイムで」` and `「言い直すと、その場で図も直る」` from chat.');
  const out = unprotect('チャットから`「リアルタイムで」`描き、`「言い直すと、その場で図も直る」`とされます。', p.spans);
  assert.deepEqual(hard(src, out), []);
  assert.deepEqual(hard(src, '「リアルタイムで」描き、「言い直すと、その場で図も修正される」とされます。'), ['Japanese span lost: 「言い直すと、その場で図も直る」']);
  // Latin words and spaces inside the quote belong to it; a nested quote too.
  assert.deepEqual(japaneseSpans('Tap 「Safari Web ページ」 now.'), ['「Safari Web ページ」']);
  assert.deepEqual(japaneseSpans('He wrote 「これは『仮』です。」 there.'), ['「これは『仮』です。」']);
  // Text beside a quote, and an open quote, work as before.
  assert.deepEqual(japaneseSpans('The 設定「表示」 tab and 「途中 here'), ['設定「表示」', '「途中']);
  // A quote without Japanese is no Japanese span.
  assert.deepEqual(japaneseSpans('Choose 「Allow」 here.'), []);
});

test('a quote around a code span is not one unit', () => {
  const src = 'Write 「`notes/a.md` を読んで、続きから進めてください」 in the chat.';
  const p = protect(src, ja);
  const out = unprotect(p.text.replace('Write ', '').replace(' in the chat.', ' とチャットに書いてください。'), p.spans);
  assert.ok(out.includes('「`notes/a.md` を読んで、続きから進めてください」'));
  assert.deepEqual(hard(src, out), []);
});

test('an English sentence that comes back unchanged is a failure; names are not', () => {
  const first = 'The first block says 「共有シート から アプリ を受け取る」.';
  assert.deepEqual(hard(first, first), ['sentence left in English']);
  const title = 'ノットボーイ stays under 本, with 漫画 in its 備考';
  assert.deepEqual(hard(title, title), ['sentence left in English']);
  for (const name of ['Orca', 'Claude Code', 'draw.io, Mermaid, ADDT, Bizagi Modeler', 'iGrafx, smoove J-SOX, ARIS, SAP Signavio', 'INFO-1', 'npm run build', 'Solomon\'s Ring']) {
    assert.deepEqual(hard(name, name), [], name);
  }
  // Only Japanese has this rule.
  assert.deepEqual(check('This is the end of it.', 'This is the end of it.', [], false, generic('de', 'German')).hard, []);
});

test('an English sentence around long Japanese quotes is translated, Japanese text is still skipped', () => {
  assert.ok(!ja.isMostlyTarget('The first block says 「共有シート から アプリ、その他18個 を受け取る」.'));
  assert.ok(!ja.isMostlyTarget('ノットボーイミーツガール stays under 本, with 漫画 in its 備考'));
  for (const text of [
    '「Do not use the file」と書いてください。',
    'Orca の設定で Claude を選びます。',
    '**授権で起動したもの**',
    '入社の準備',
    '`git push to the main branch` を実行します。',
  ]) assert.ok(ja.isMostlyTarget(text), text);
});

test('a dollar amount must not become yen', () => {
  const src = 'A team pays about 86,400 円 per year for A and about $2,700 per year for B.';
  assert.deepEqual(hard(src, 'チームはAに年間約86,400円、Bに年間約2,700円を支払います。'), ['currency changed: $2,700']);
  assert.deepEqual(hard(src, 'チームはAに年間約86,400円、Bに年間約2,700ドルを支払います。'), []);
  assert.deepEqual(hard('It costs $45,000.', '費用は4万5000円です。'), ['currency changed: $45,000']);
  assert.deepEqual(hard('It costs $45,000.', '費用は4万5000ドルです。'), []);
  assert.deepEqual(hard('It costs $7 per seat.', '1シートあたり$7です。'), []);
  // Both amounts are in the source.
  assert.deepEqual(hard('It costs $7 or 7 円.', '7ドルまたは7円です。'), []);
});

test('the engine marks a sentence that stays English', async () => {
  const backend: Backend = {
    cacheId: 'echo', maxConcurrency: 1, remote: false, attempts: (form) => [form, undefined], warm() {}, status: () => ({}), async stop() {}, stopSync() {},
    translate: async (req) => ({ text: req.text, truncated: false }),
  } as Backend;
  const cfg = loadConfig({ SOLOMONS_RING_DATA: mkdtempSync(join(tmpdir(), 'sr-')) });
  const e = new Engine({ ...cfg, commonGlossary: '' }, new Store(':memory:'), backend, () => {});
  const r = await e.translate({ text: 'Orca\n\nThe first block says 「共有」.' });
  assert.equal(r.text, 'Orca\n\n〔未訳〕The first block says 「共有」.');
});

test('the cache keeps the English text, also in a database of an older core', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-'));
  const old = new DatabaseSync(join(dir, 'core.sqlite'));
  old.exec('CREATE TABLE translation (key TEXT PRIMARY KEY, out TEXT NOT NULL, soft TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER NOT NULL, hits INTEGER NOT NULL DEFAULT 0)');
  old.exec("INSERT INTO translation VALUES ('k0', '古い', '[]', 1, 1, 0)");
  old.close();
  // Opened twice: the column is added only once.
  new Store(dir).close();
  const s = new Store(dir);
  assert.equal(s.get('k0')?.out, '古い');
  s.put('k1', 'こんにちは', [], 'Hello.');
  s.close();
  const db = new DatabaseSync(join(dir, 'core.sqlite'));
  assert.deepEqual(db.prepare('SELECT key, src FROM translation ORDER BY key').all().map((r) => ({ ...r })), [
    { key: 'k0', src: null },
    { key: 'k1', src: 'Hello.' },
  ]);
  db.close();
});

test('the cache keeps how a text was translated, and a hit fills rows of an older core (0.16.0)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-'));
  const glossary = join(dir, 'glossary.txt');
  writeFileSync(glossary, 'start race = 起動の競合\n');
  let calls = 0;
  const backend: Backend = {
    cacheId: 'fixed', maxConcurrency: 1, remote: false, attempts: (form) => [form, undefined], warm() {}, status: () => ({}), async stop() {}, stopSync() {},
    translate: async () => (calls++, { text: '起動の競合です。', truncated: false }),
  } as Backend;
  const cfg = { ...loadConfig({ SOLOMONS_RING_DATA: dir }), commonGlossary: glossary, userGlossary: join(dir, 'none.txt') };
  const rows = () => {
    const db = new DatabaseSync(join(dir, 'core.sqlite'));
    const r = db.prepare('SELECT src, meta, created FROM translation ORDER BY rowid').all() as Array<{ src: string | null; meta: string | null; created: number }>;
    db.close();
    return r.map((x) => ({ src: x.src, meta: x.meta === null ? null : JSON.parse(x.meta), created: x.created }));
  };
  const run = async (f: (e: Engine) => unknown) => {
    const s = new Store(dir);
    await f(new Engine(cfg, s, backend, () => {}));
    s.close();
  };
  const text = 'This is the start race.';
  const entries = [{ en: 'start race', target: '起動の競合' }];

  await run((e) => e.translate({ text }));
  await run((e) => e.translate({ text, kind: 'document' }));
  const fresh = rows();
  assert.deepEqual(fresh.map((r) => [r.src, r.meta.kind, r.meta.entries, r.meta.core]), [[text, 'chat', entries, VERSION], [text, 'document', entries, VERSION]]);
  assert.ok(fresh[0].meta.form);
  assert.equal(calls, 2);

  // A filled row stays as it is.
  await run((e) => e.translate({ text }));
  assert.deepEqual(rows(), fresh);

  // Rows of an older core: a request and a prefetch fill them, without a core version.
  const without = (m: Record<string, unknown>) => Object.fromEntries(Object.entries(m).filter(([k]) => k !== 'core'));
  for (const use of [(e: Engine) => e.translate({ text }), (e: Engine) => e.prefetch({ text })]) {
    const db = new DatabaseSync(join(dir, 'core.sqlite'));
    db.exec('UPDATE translation SET src = NULL, meta = NULL');
    db.close();
    await run(use);
    assert.deepEqual(rows(), [{ ...fresh[0], meta: without(fresh[0].meta) }, { src: null, meta: null, created: fresh[1].created }]);
  }
  assert.equal(calls, 2);
});

test('a database of core 0.15.0 gets the column meta', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-'));
  const old = new DatabaseSync(join(dir, 'core.sqlite'));
  old.exec('CREATE TABLE translation (key TEXT PRIMARY KEY, out TEXT NOT NULL, soft TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER NOT NULL, hits INTEGER NOT NULL DEFAULT 0, src TEXT)');
  old.exec("INSERT INTO translation VALUES ('k0', '訳', '[]', 1, 1, 0, 'Text')");
  old.close();
  const s = new Store(dir);
  assert.equal(s.get('k0', 'Text', { form: 'plain', kind: 'chat', entries: [] })?.out, '訳');
  s.close();
  const db = new DatabaseSync(join(dir, 'core.sqlite'));
  const row = db.prepare('SELECT src, meta, hits FROM translation').get() as { src: string; meta: string; hits: number };
  db.close();
  assert.deepEqual([row.src, JSON.parse(row.meta), row.hits], ['Text', { form: 'plain', kind: 'chat', entries: [] }, 1]);
});

test('the common dictionary: entries of the analysis, no entry for "branch"', () => {
  const g = glossaryFor(join(CORE_DIR, 'languages', 'ja', 'glossary.txt'), undefined, 'ja').entries;
  const target = (text: string) => select(g, text).map((e) => e.target);
  assert.deepEqual(target('One day'), ['1日']);
  assert.deepEqual(target('Differentiation'), ['差別化']);
  assert.deepEqual(target('Quote only'), ['要見積もり']);
  assert.deepEqual(target('the start race'), ['起動の競合']);
  assert.deepEqual(target('both branches'), []);
  // 2026-12-16, from the first export of translation pairs.
  assert.deepEqual(target('Kiro'), ['Kiro']);
  assert.deepEqual(target('Quote needed'), ['要見積もり']);
  assert.deepEqual(target('Open points'), ['未解決の点']);
});

test('a word inside a code span selects no dictionary entry (0.16.1)', () => {
  const g = [{ en: 'session', target: 'セッション' }, { en: 'status bar', target: 'ステータスバー' }];
  const en = (text: string) => select(g, text).map((e) => e.en);
  assert.deepEqual(en('Run the `session_snapshot` skill, then read `docs/session.md`.'), []);
  assert.deepEqual(en('The session wrote `session.md`.'), ['session']);
  // A code span between two words does not join them, and an open backtick hides nothing.
  assert.deepEqual(en('The status `x` bar'), []);
  assert.deepEqual(en('An open ` before the session'), ['session']);
});

test('a short English heading or label with Japanese names or units is translated (core 0.19.1)', () => {
  for (const text of [
    'Sales of 北店 (万円)',
    'Costs of 東京中央支店 (千円)',
    'Sales of さくら支店 (万円)',
    'Unit: 万円',
    'Cost (万円)',
    'Change in 売上',
    '北店 and 南店',
    'Sales of 「北店」',
  ]) assert.ok(!ja.isMostlyTarget(text), text);
});

test('short Japanese text with Latin names is still skipped', () => {
  for (const text of [
    '設定画面',
    '北店',
    'A案',
    'A案 / B案',
    'OR 検索',
    'Orca 設定画面',
    'Claude の設定',
    'GitHub: 連携済み',
    'macOS（推奨設定）',
    'API キー',
    'Internet of Things の説明を読んで設定を変える',
    '見出しの「Sales of 北店」が英語のまま残る',
    'coreでは「Sales of 北店 (万円)」のようなテキストが英語のまま残ります。',
    'これは日本語の文です。`Sales of 北店` を使います。',
    'Orca と Claude を使います。',
  ]) assert.ok(ja.isMostlyTarget(text), text);
});
