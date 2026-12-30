import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Backend, PieceRequest, Translation } from '../src/backends/backend.ts';
import { LlamaServerBackend } from '../src/backends/llama-server.ts';
import { buildPrompt, PROMPT_VERSION } from '../src/backends/plamo-prompt.ts';
import { cacheKey, Store } from '../src/cache.ts';
import { check, protect, unprotect } from '../src/checks.ts';
import { loadConfig, type Config, type LlamaServerSettings } from '../src/config.ts';
import { glossaryFor, parseGlossary, select } from '../src/glossary.ts';
import { isMostlyJapanese, ja } from '../src/languages/ja.ts';
import { parse, render, slots, splitLong } from '../src/markdown.ts';
import { Engine } from '../src/translate.ts';

/** Base settings from an empty data folder: the tests never read the user's settings.json. */
const config = loadConfig({ SOLOMONS_RING_DATA: mkdtempSync(join(tmpdir(), 'sr-base-')) });

function llama(c: Config): LlamaServerSettings {
  assert.equal(c.backend.type, 'llama-server');
  return c.backend as LlamaServerSettings;
}

const SAMPLE = [
  '# What I found',
  '',
  'This is a paragraph',
  'that spans two lines.',
  '',
  '- First item with `code`.',
  '  continued here.',
  '1. **Bold lead.** The body sentence.',
  '',
  '```ts',
  'const x = 1; // not translated',
  '```',
  '',
  '| Name | Value |',
  '|---|---:|',
  '| Speed | 36.8 |',
  '',
  '::orca-visual{file="a.html"}',
  '<details>',
  '> A quote.',
  '---',
].join('\n');

test('markdown: slots are the text parts only', () => {
  const lines = parse(SAMPLE, ja.labelPunct);
  const srcs = slots(lines).map((s) => s.src);
  assert.deepEqual(srcs, [
    'What I found',
    'This is a paragraph that spans two lines.',
    'First item with `code`. continued here.',
    'Bold lead',
    'The body sentence.',
    'Name',
    'Value',
    'Speed',
    'A quote.',
  ]);
});

test('markdown: structure is kept around the translated parts', () => {
  const out = render(parse(SAMPLE, ja.labelPunct), (s) => `<${s.src}>`);
  const want = [
    '# <What I found>',
    '',
    '<This is a paragraph that spans two lines.>',
    '',
    '- <First item with `code`. continued here.>',
    '1. **<Bold lead>。** <The body sentence.>',
    '',
    '```ts',
    'const x = 1; // not translated',
    '```',
    '',
    '| <Name> | <Value> |',
    '|---|---:|',
    '| <Speed> | 36.8 |',
    '',
    '::orca-visual{file="a.html"}',
    '<details>',
    '> <A quote.>',
    '---',
  ].join('\n');
  assert.equal(out, want);
});

test('markdown: identity render gives the same text up to joined paragraph lines', () => {
  const text = '## Title\n\nOne.\n\n```\nx|y\n```\n| a | b |\n|---|---|';
  assert.equal(render(parse(text, ja.labelPunct), (s) => s.src), text);
});

test('markdown: form, Japanese test, long split', () => {
  const [title, body] = slots(parse('# Title\n\nA sentence. Another one.', ja.labelPunct));
  assert.equal(title.form, 'plain');
  assert.equal(body.form, 'polite');
  const lead = render(parse('**The mod covers both directions.** Body.', ja.labelPunct), (s) => `<${s.src}|${s.form}>`);
  assert.equal(lead, '**<The mod covers both directions.|polite>** <Body.|polite>');
  const inSentence = slots(parse('- **Grant WebSearch permission** and I will look it up.', ja.labelPunct));
  assert.deepEqual(inSentence.map((s) => s.src), ['**Grant WebSearch permission** and I will look it up.']);
  const codeCells = slots(parse('| `Your branch is ahead` | You have commits. | `git push` |\n\n`npm test`', ja.labelPunct));
  assert.deepEqual(codeCells.map((s) => s.src), ['You have commits.']);
  const colon = render(parse('**Input**: the text.', ja.labelPunct), (s) => `<${s.src}>`);
  assert.equal(colon, '**<Input>**：<the text.>');
  assert.ok(isMostlyJapanese('これは日本語の文です。`code` を使います。'));
  assert.ok(!isMostlyJapanese('Keep the term 作業中 as it is in the reply.'));
  const long = 'Alpha beta gamma. '.repeat(100).trim();
  const pieces = splitLong(long, 200);
  assert.ok(pieces.length > 1 && pieces.every((p) => p.length <= 200));
  assert.equal(pieces.join(' '), long);
});

test('markdown: the long split never loses text (review of 2026-12-06)', () => {
  const bare = (s: string) => s.replace(/\s+/g, '');
  const cases: Array<[string, number]> = [
    ['Version 1.2 uses e.g. example.com.', 16],
    ['See core/src/markdown.ts for the split. The value is 1.5 and the URL is https://example.com/a.b?c=1. Done now.', 40],
    ['Alpha beta. ' + 'Run `npm.test` with v2.3.4 here. '.repeat(40) + 'End.', 1200],
    ['One sentence without an end ' + 'word '.repeat(300), 200],
    ['Quote "this." Then (that!) and `a. b` stay. Last one?', 20],
  ];
  for (const [text, max] of cases) {
    const pieces = splitLong(text, max);
    assert.equal(bare(pieces.join('')), bare(text), text.slice(0, 40));
    assert.ok(pieces.every((p) => p.length > 0));
  }
  // Ends are cut only before a space, never inside "1.5", "example.com" or a code span.
  assert.deepEqual(splitLong('The value is 1.5 here. See example.com now. Run `a. b` too.', 30), [
    'The value is 1.5 here.',
    'See example.com now.',
    'Run `a. b` too.',
  ]);
  assert.deepEqual(splitLong('Quote "this." Then (that!) and more.', 15), ['Quote "this."', 'Then (that!)', 'and more.']);
  // A sentence longer than the limit stays one piece.
  assert.equal(splitLong('word '.repeat(100).trim(), 50).length, 1);
});

test('glossary: the user file wins over the common one, the project over both; no trust needed (2026-12-14)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-'));
  const common = join(dir, 'common.txt');
  const user = join(dir, 'glossary.ja.txt');
  writeFileSync(common, 'session = セッション\nworker = ワーカー\n');
  writeFileSync(user, 'context: The user writes tools named Argus.\nArgus = Argus\nworker = 作業者\n');
  const proj = join(dir, 'proj');
  mkdirSync(join(proj, '.solomons-ring'), { recursive: true });
  writeFileSync(join(proj, '.solomons-ring', 'glossary.txt'), 'context: A tool for orders.\nworker = 担当者\n');
  const byEn = (g: ReturnType<typeof glossaryFor>) => Object.fromEntries(g.entries.map((e) => [e.en, e.target]));
  // No project trusted: common and user file.
  const g = glossaryFor([common, user], proj, 'ja', []);
  assert.deepEqual(byEn(g), { session: 'セッション', worker: '作業者', Argus: 'Argus' });
  assert.equal(g.context, 'The user writes tools named Argus.');
  assert.deepEqual(g.files, [common, user]);
  // The project trusted: it wins, and both contexts are kept.
  const t = glossaryFor([common, user], proj, 'ja', [proj]);
  assert.equal(byEn(t).worker, '担当者');
  assert.equal(t.context, 'The user writes tools named Argus. A tool for orders.');
  // A missing user file or an empty path is skipped.
  assert.deepEqual(byEn(glossaryFor([common, join(dir, 'none.txt'), ''], undefined, 'ja')), { session: 'セッション', worker: 'ワーカー' });
});

test('config: the user glossary is glossary.<language>.txt in the data folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-'));
  assert.equal(loadConfig({ SOLOMONS_RING_DATA: dir }).userGlossary, join(dir, 'glossary.ja.txt'));
  assert.equal(loadConfig({ SOLOMONS_RING_DATA: dir, SOLOMONS_RING_LANGUAGE: 'de' }).userGlossary, join(dir, 'glossary.de.txt'));
  assert.equal(loadConfig({ SOLOMONS_RING_DATA: dir, SOLOMONS_RING_USER_GLOSSARY: join(dir, 'x.txt') }).userGlossary, join(dir, 'x.txt'));
});

test('glossary: parse, project wins, selection with plurals', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-'));
  const common = join(dir, 'common.txt');
  writeFileSync(common, '# c\nsession = セッション\nstatus bar = ステータスバー\nbar = バー\nOrca = Orca\n');
  const proj = join(dir, 'proj', 'sub');
  mkdirSync(join(dir, 'proj', '.solomons-ring'), { recursive: true });
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(dir, 'proj', '.solomons-ring', 'glossary.txt'), 'context: A tool for orders.\nsession = 作業セッション  # 2026-12-03 test\n');
  const g = glossaryFor(common, proj, 'ja');
  assert.equal(g.context, 'A tool for orders.');
  const hits = select(g.entries, 'Two sessions show the Status Bar in orca.');
  assert.deepEqual(hits, [
    { en: 'Orca', target: 'Orca' },
    { en: 'session', target: '作業セッション' },
    { en: 'status bar', target: 'ステータスバー' },
  ]);
  assert.deepEqual(select(g.entries, 'orcas'), [{ en: 'Orca', target: 'Orca' }]);
  assert.deepEqual(select(g.entries, 'sessionless'), []);
  // "es" only after s, x, z, ch and sh: "mod" does not match "modes" (Argus, 2026-12-09).
  const plurals = [
    { en: 'mod', target: 'mod' },
    { en: 'box', target: '箱' },
    { en: 'branch', target: 'ブランチ' },
  ];
  assert.deepEqual(select(plurals, 'mutate modes'), []);
  assert.deepEqual(select(plurals, 'two mods'), [{ en: 'mod', target: 'mod' }]);
  assert.deepEqual(select(plurals, 'boxes and branches'), [
    { en: 'box', target: '箱' },
    { en: 'branch', target: 'ブランチ' },
  ]);
  assert.deepEqual(parseGlossary('C# = C#  # a note').entries, [{ en: 'C#', target: 'C#' }]);
});

test('checks: hard and soft', () => {
  const g = [{ en: 'hook', target: 'フック' }];
  const ok = check('The `x` hook runs 3 times for 作業中.', '`x` フックは作業中に3回実行されます。', g, false, ja);
  assert.deepEqual(ok, { hard: [], soft: [] });
  const bad = check('The `x` hook runs 3 times for 作業中.', 'フックは進行中に実行されます。', g, true, ja);
  assert.ok(bad.hard.some((h) => h.includes('token limit')));
  assert.ok(bad.hard.some((h) => h.includes('code span')));
  assert.ok(bad.hard.some((h) => h.includes('Japanese span')));
  assert.ok(bad.soft.includes('number: 3'));
  assert.deepEqual(check('184,000 characters and 75.5 million tokens', '18万4000文字と7,550万トークン', [], false, ja).soft, []);
  assert.deepEqual(check('Orca', 'Orca', [], false, ja).hard, []);
  assert.ok(check('Hello world', 'Hello world!', [], false, ja).hard.includes('no Japanese in the result'));
  assert.deepEqual(check('−0.07 to +0.05', '−0.07〜+0.05', [], false, ja).hard, []);
  assert.ok(check('Use the new version', 'Use v2', [], false, ja).hard.includes('no Japanese in the result'));
});

test('checks: Japanese terms are protected as code spans and restored', () => {
  const src = '**#1** 「使っていた時間」 counts only under 設定 → 見た目, not in `「既存」`.';
  const p = protect(src, ja);
  assert.equal(p.text, '**#1** `「使っていた時間」` counts only under `設定` → `見た目`, not in `「既存」`.');
  assert.deepEqual(p.spans, ['「使っていた時間」', '設定', '見た目']);
  const out = unprotect('**#1** `「使っていた時間」`は`設定`→`見た目`の下でのみ数えます（`「既存」`は除く）。', p.spans);
  assert.equal(out, '**#1** 「使っていた時間」は設定→見た目の下でのみ数えます（`「既存」`は除く）。');
  assert.deepEqual(check(src, out, [], false, ja).hard, []);
});

test('prompt: format and escape', () => {
  const p = buildPrompt('en', 'ja', 'a <|plamo:tag|> b', 'ctx', [{ en: 'hook', target: 'フック' }], 'polite');
  assert.equal(
    p,
    '<|plamo:tag|>dataset<|plamo:msg|>translation<|plamo:tag|>context<|plamo:msg|>ctx' +
      '<|plamo:tag|>glossary<|plamo:index|>hook<|plamo:item|>フック' +
      '<|plamo:tag|>input<|plamo:key|>lang<|plamo:val|>en<|plamo:msg|>a <|plamo :tag|> b' +
      '<|plamo:tag|>output<|plamo:key|>lang<|plamo:val|>ja<|plamo:key|>form<|plamo:val|>polite<|plamo:msg|>',
  );
});

/** A back end that answers "訳:" + the input text, after a delay. It retries like PLaMo. */
function fake(delayMs = 0, calls: string[] = []) {
  const requests: PieceRequest[] = [];
  return {
    calls,
    requests,
    cacheId: 'fake|model|p1',
    maxConcurrency: 1,
    remote: false,
    attempts: (form: 'polite' | 'plain') => [form, undefined],
    warm() {},
    status: () => ({}),
    async stop() {},
    stopSync() {},
    async translate(req: PieceRequest): Promise<Translation> {
      requests.push(req);
      calls.push(req.text);
      await new Promise((r) => setTimeout(r, delayMs));
      if (req.text.includes('FAIL')) return { text: 'no japanese', truncated: false };
      return { text: `訳:${req.text}`, truncated: false };
    },
  } satisfies Backend & { calls: string[]; requests: PieceRequest[] };
}

function engine(t: ReturnType<typeof fake>) {
  const dir = mkdtempSync(join(tmpdir(), 'sr-'));
  writeFileSync(join(dir, 'g.txt'), '');
  const cfg = { ...config, commonGlossary: join(dir, 'g.txt'), userGlossary: join(dir, 'missing-user.txt') };
  return new Engine(cfg, new Store(':memory:'), t, () => {});
}

test('engine: translates, caches, keeps code and Japanese', async () => {
  const t = fake();
  const e = engine(t);
  const text = '# Title\n\nHello there.\n\n```\ncode\n```\n\nこれは Orca の日本語の文です。';
  const r1 = await e.translate({ text });
  assert.equal(r1.status, 'ok');
  assert.equal(r1.text, '# 訳:Title\n\n訳:Hello there.\n\n```\ncode\n```\n\nこれは Orca の日本語の文です。');
  assert.deepEqual([r1.translated, r1.cached, r1.skipped], [2, 0, 1]);
  const r2 = await e.translate({ text });
  assert.deepEqual([r2.translated, r2.cached], [0, 2]);
  assert.equal(t.calls.length, 2);
});

test('engine: failed check stays English with the mark, after one retry', async () => {
  const t = fake();
  const e = engine(t);
  const r = await e.translate({ text: 'Good one.\n\nFAIL here.' });
  assert.equal(r.status, 'partial');
  assert.equal(r.text, `訳:Good one.\n\n${ja.untranslatedMark}FAIL here.`);
  assert.equal(r.failed, 1);
  const tries = t.requests.filter((q) => q.text.includes('FAIL'));
  assert.deepEqual(tries.map((q) => q.form), ['polite', undefined]);
  assert.deepEqual([tries[0].from, tries[0].to, tries[0].maxTokens], ['en', 'ja', 96 + Math.ceil('FAIL here.'.length * 1.2)]);
});

test('engine: a back end with one attempt is asked once', async () => {
  const t = { ...fake(), attempts: (form: 'polite' | 'plain') => [form] };
  const e = new Engine({ ...config, commonGlossary: join(tmpdir(), 'missing-glossary.txt'), userGlossary: join(tmpdir(), 'missing-glossary.txt') }, new Store(':memory:'), t, () => {});
  await e.translate({ text: 'FAIL here.' });
  assert.equal(t.calls.length, 1);
});

test('cache key: back end, language and prompt version are part of it', async () => {
  const base = { src: 'Hello.', dir: 'en-ja', form: 'polite', context: 'c', glossary: [], backend: 'llama-server|m|plamo-prompt-1' };
  const k = cacheKey(base);
  assert.notEqual(cacheKey({ ...base, dir: 'en-ko' }), k);
  assert.notEqual(cacheKey({ ...base, backend: 'llama-server|m|plamo-prompt-2' }), k);
  assert.notEqual(cacheKey({ ...base, backend: 'openai-compatible|m|chat-1' }), k);
  // Two back ends do not share translations through the engine either.
  const store = new Store(':memory:');
  const cfg = { ...config, commonGlossary: join(tmpdir(), 'missing-glossary.txt'), userGlossary: join(tmpdir(), 'missing-glossary.txt') };
  const a = fake();
  await new Engine(cfg, store, a, () => {}).translate({ text: 'Hello.' });
  const b = { ...fake(), cacheId: 'other|model|p1' };
  const r = await new Engine(cfg, store, b, () => {}).translate({ text: 'Hello.' });
  assert.deepEqual([r.cached, r.translated, b.calls.length], [0, 1, 1]);
  const again = await new Engine(cfg, store, fake(), () => {}).translate({ text: 'Hello.' });
  assert.equal(again.cached, 1);
});

test('llama-server back end: cache id, attempts, PLaMo prompt', async () => {
  const cfg = loadConfig({ SOLOMONS_RING_DATA: mkdtempSync(join(tmpdir(), 'sr-cfg-')), SOLOMONS_RING_PLAMO_URL: 'http://127.0.0.1:1' });
  const b = new LlamaServerBackend({ ...llama(cfg), modelId: 'plamo-x' }, cfg.dataDir, () => {});
  assert.equal(b.cacheId, `llama-server|plamo-x|plamo-prompt-${PROMPT_VERSION}`);
  assert.deepEqual(b.attempts('plain'), ['plain', undefined]);
  assert.equal(b.status().state, 'ready');
  // The fixed server does not answer: the error reaches the engine, which shows the original text.
  await assert.rejects(b.translate({ text: 'x', from: 'en', to: 'ja', context: 'c', glossary: [], maxTokens: 8 }));
});

test('config: defaults without a settings file hold no paths of a PC', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-cfg-'));
  const cfg = loadConfig({ SOLOMONS_RING_DATA: dir });
  assert.deepEqual(cfg.settingsProblems, []);
  assert.equal(cfg.settingsFile, join(dir, 'settings.json'));
  assert.equal(llama(cfg).server, undefined);
  assert.equal(llama(cfg).model, undefined);
  assert.equal(llama(cfg).modelId, 'plamo-3-translate');
  assert.equal(llama(cfg).draftModel, join(dir, 'models', 'plamo-3-translate-0.8b-Q4_K_M.gguf'));
  assert.deepEqual([cfg.port, cfg.language, llama(cfg).port, llama(cfg).idleMs], [8790, 'ja', 8095, 600_000]);
});

test('config: the example settings file has no problems', () => {
  const example = join(import.meta.dirname, '..', 'settings.example.json');
  const cfg = loadConfig({ SOLOMONS_RING_DATA: mkdtempSync(join(tmpdir(), 'sr-cfg-')), SOLOMONS_RING_SETTINGS: example });
  assert.deepEqual(cfg.settingsProblems, []);
  assert.equal(llama(cfg).modelId, 'plamo-3-translate-31b-Q4_K_M');
  assert.equal(llama(cfg).draftModel, join(import.meta.dirname, '..', 'models', 'plamo-3-translate-0.8b-Q4_K_M.gguf'));
});

test('config: the settings file, its problems, and environment variables over it', () => {
  const SERVER = process.platform === 'win32' ? 'C:\\llm\\llama-server.exe' : '/llm/llama-server';
  const dir = mkdtempSync(join(tmpdir(), 'sr-cfg-'));
  writeFileSync(
    join(dir, 'settings.json'),
    '\uFEFF' +
      JSON.stringify({
        port: 8799,
        language: 'ko',
        colour: 'red',
        backend: { type: 'llama-server', server: SERVER, model: join('models', 'plamo-3-translate-31b-Q4_K_M.gguf'), needFreeMiB: 'much', scanPorts: [8095] },
      }),
  );
  const cfg = loadConfig({ SOLOMONS_RING_DATA: dir });
  assert.equal(cfg.port, 8799);
  assert.equal(cfg.language, 'ko');
  assert.equal(llama(cfg).server, SERVER);
  assert.equal(llama(cfg).model, join(dir, 'models', 'plamo-3-translate-31b-Q4_K_M.gguf'));
  assert.equal(llama(cfg).modelId, 'plamo-3-translate-31b-Q4_K_M');
  assert.deepEqual(llama(cfg).scanPorts, [8095]);
  assert.equal(llama(cfg).needFreeMiB, 20300);
  assert.deepEqual(cfg.settingsProblems, [
    'colour: unknown setting, ignored',
    'backend.needFreeMiB: expected an amount in MiB, a whole number from 0 to 10000000, ignored',
  ]);
  const env = loadConfig({ SOLOMONS_RING_DATA: dir, SOLOMONS_RING_PORT: '9000', SOLOMONS_RING_PLAMO_IDLE_MS: '5' });
  assert.deepEqual([env.port, llama(env).idleMs], [9000, 5]);

  writeFileSync(join(dir, 'bad.json'), '{ "port": ');
  const bad = loadConfig({ SOLOMONS_RING_DATA: dir, SOLOMONS_RING_SETTINGS: join(dir, 'bad.json') });
  assert.equal(bad.port, 8790);
  assert.match(bad.settingsProblems[0], /^cannot read /);
  writeFileSync(join(dir, 'other.json'), JSON.stringify({ backend: { type: 'deepl' } }));
  assert.deepEqual(loadConfig({ SOLOMONS_RING_DATA: dir, SOLOMONS_RING_SETTINGS: join(dir, 'other.json') }).settingsProblems, [
    'backend.type: "deepl" is not supported yet, ignored',
  ]);
});

test('engine: deadline returns the ready blocks; all-Japanese is skipped', async () => {
  const t = fake(150);
  const e = engine(t);
  const r = await e.translate({ text: 'One.\n\nTwo.\n\nThree.', deadlineMs: 400 });
  assert.equal(r.status, 'partial');
  assert.ok(r.late >= 1 && r.translated >= 1, JSON.stringify(r));
  const s = await e.translate({ text: 'すべて日本語の返答です。' });
  assert.equal(s.status, 'skipped');
  assert.equal(s.text, 'すべて日本語の返答です。');
});

test('engine: newest request first', async () => {
  const t = fake(50);
  const e = engine(t);
  const a = e.translate({ text: 'A1.\n\nA2.\n\nA3.', session: 'a' });
  await new Promise((r) => setTimeout(r, 10));
  const b = e.translate({ text: 'B1.', session: 'b' });
  await Promise.all([a, b]);
  assert.deepEqual(t.calls, ['A1.', 'B1.', 'A2.', 'A3.']);
});

test('engine: unavailable translator gives the original text', async () => {
  const e = new Engine(
    { ...config, commonGlossary: join(tmpdir(), 'missing-glossary.txt'), userGlossary: join(tmpdir(), 'missing-glossary.txt') },
    new Store(':memory:'),
    { ...fake(), translate: async () => Promise.reject(new Error('down')) },
    () => {},
  );
  const r = await e.translate({ text: 'Hello.' });
  assert.equal(r.status, 'unavailable');
  assert.equal(r.text, 'Hello.');
});

test('engine: prefetch fills the cache for the final request', async () => {
  const t = fake(20);
  const e = engine(t);
  const p = e.prefetch({ text: 'First paragraph.\n\nSecond paragraph.\n\n', session: 's' });
  assert.deepEqual(p, { queued: 2, known: 0 });
  // The same text again: nothing new.
  assert.deepEqual(e.prefetch({ text: 'First paragraph.\n\n', session: 's' }), { queued: 0, known: 1 });
  await new Promise((r) => setTimeout(r, 120));
  const r = await e.translate({ text: 'First paragraph.\n\nSecond paragraph.\n\nThird one.', session: 's' });
  assert.equal(r.status, 'ok');
  assert.deepEqual([r.cached, r.translated], [2, 1]);
  assert.deepEqual(t.calls, ['First paragraph.', 'Second paragraph.', 'Third one.']);
});

test('engine: a waited piece goes before prefetched pieces; prefetched pieces survive a deadline', async () => {
  const t = fake(40);
  const e = engine(t);
  e.prefetch({ text: 'P1.\n\nP2.\n\nP3.', session: 'a' });
  await new Promise((r) => setTimeout(r, 10));
  // P1 runs now. W1 is waited for, so it goes before P2 and P3; W2 starts but is cancelled at the deadline.
  const w = await e.translate({ text: 'W1.\n\nW2.', session: 'b', deadlineMs: 90 });
  assert.equal(w.status, 'partial');
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(t.calls, ['P1.', 'W1.', 'W2.', 'P2.', 'P3.']);
  assert.equal(e.queueLength, 0);
});

test('engine: the prefetch queue has a limit', async () => {
  const t = fake(30);
  const e = engine(t);
  e.maxPrefetchQueued = 2;
  e.prefetch({ text: 'A.\n\nB.\n\nC.\n\nD.\n\nE.', session: 'a' });
  await new Promise((r) => setTimeout(r, 200));
  // The oldest pieces leave the queue before anything runs.
  assert.deepEqual(t.calls, ['D.', 'E.']);
  assert.equal(e.queueLength, 0);
});

test('engine: background documents wait behind chat replies and use the document context', async () => {
  const t = fake(40);
  const e = engine(t);
  const doc = e.translate({ text: 'D1.\n\nD2.\n\nD3.', session: 'doc', kind: 'document', background: true });
  await new Promise((r) => setTimeout(r, 10));
  // D1 runs now; the chat reply comes later but goes before D2 and D3.
  const chat = e.translate({ text: 'C1.', session: 'chat' });
  await Promise.all([doc, chat]);
  assert.deepEqual(t.calls, ['D1.', 'C1.', 'D2.', 'D3.']);
});

