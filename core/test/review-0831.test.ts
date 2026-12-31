// The findings of the two reviews of 2026-12-31 (Codex and agy) on core 0.20.0: each test fails
// with the code that they reviewed.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { startCore } from '../src/app.ts';
import type { Backend, PieceRequest } from '../src/backends/backend.ts';
import { Store } from '../src/cache.ts';
import { missingNumbers, protectNumbers } from '../src/checks.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { chunks, matchChunks, summary, translateDocument } from '../src/doc.ts';
import { generic } from '../src/languages/generic.ts';
import { ja } from '../src/languages/ja.ts';
import { parse, slots } from '../src/markdown.ts';
import { callTool, type ToolContext } from '../src/mcp-protocol.ts';
import { Engine } from '../src/translate.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'sr-0831-'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until something is true, however slow the computer is. */
const until = async (what: () => boolean) => {
  const end = Date.now() + 20_000;
  while (!what() && Date.now() < end) await sleep(5);
  // The run notes its result right after it wrote the file.
  await sleep(30);
};
const config = (over: Partial<Config> = {}): Config => {
  const dir = tmp();
  return { ...loadConfig({ SOLOMONS_RING_DATA: dir, SOLOMONS_RING_PLAMO_URL: 'http://127.0.0.1:1' }), port: 0, commonGlossary: join(dir, 'no'), userGlossary: join(dir, 'no'), ...over };
};
const backend = (translate: Backend['translate'], over: Partial<Backend> = {}): Backend => ({
  cacheId: 'f', maxConcurrency: 1, remote: false, attempts: (f) => [f], warm() {}, status: () => ({ type: 'f' }), async stop() {}, stopSync() {}, translate, ...over,
});
const engine = (b: Backend, cfg = config()) => new Engine(cfg, new Store(':memory:'), b, () => {});
const ok = async (text: string) => ({ text: `訳:${text}`, status: 'ok' });

test('documents: repeated paragraphs follow their section when sections change their order', async () => {
  assert.deepEqual(matchChunks(['A', 'd', 'B', 'd', 'C', 'd'], ['C', 'd', 'B', 'd', 'A', 'd']), [4, 5, 2, 3, 0, 1]);
  const dir = tmp();
  const [src, out] = [join(dir, 'a.md'), join(dir, 'a.ja.md')];
  writeFileSync(src, 'Part A\n\nDone.\n\nPart B\n\nDone.\n');
  await translateDocument(src, ok, ja);
  const p = readFileSync(out, 'utf8').split('\n\n');
  p[1] = 'Aは完了。';
  p[3] = 'Bは完了。\n';
  writeFileSync(out, p.join('\n\n'));
  writeFileSync(src, 'Part B\n\nDone.\n\nPart A\n\nDone.\n');
  await translateDocument(src, ok, ja);
  assert.deepEqual(chunks(readFileSync(out, 'utf8').split('\n').slice(1).join('\n')), ['訳:Part B', 'Bは完了。', '訳:Part A', 'Aは完了。']);
  // Many equal chunks: the time grows with their number only.
  const t0 = Date.now();
  matchChunks(Array(50_000).fill('a').concat('q'), ['z', ...Array(50_000).fill('a')]);
  assert.ok(Date.now() - t0 < 10_000, `${Date.now() - t0} ms`);
});

test('documents: a retry replaces only the lines that stayed English', async () => {
  const dir = tmp();
  const [src, out] = [join(dir, 'a.md'), join(dir, 'a.ja.md')];
  writeFileSync(src, '- One.\n- Two.\n');
  await translateDocument(src, async () => ({ text: '- 一。\n- 〔未訳〕Two.', status: 'partial' }), ja);
  writeFileSync(out, readFileSync(out, 'utf8').replace('- 一。', '- 手直しした一。'));
  // Again no answer: nothing is lost.
  await translateDocument(src, async (t) => ({ text: t, status: 'unavailable' }), ja);
  assert.match(readFileSync(out, 'utf8'), /- 手直しした一。\n- 〔未訳〕Two\./);
  const r = await translateDocument(src, async () => ({ text: '- 一つ目。\n- 二。', status: 'ok' }), ja);
  assert.match(readFileSync(out, 'utf8'), /- 手直しした一。\n- 二。/);
  assert.deepEqual([r.status, r.untranslatedMarks], ['ok', 0]);
});

test('documents: a chunk without an answer is reported and translated at the next run', async () => {
  const src = join(tmp(), 'a.md');
  writeFileSync(src, 'Hello there.\n\nBye.\n');
  const r = await translateDocument(src, async (t) => (t === 'Bye.' ? { text: t, status: 'unavailable' } : ok(t)), ja);
  assert.deepEqual([r.translated, r.failed, r.status], [1, 1, 'partial']);
  assert.match(summary(r, ja), /1 translated.*1 chunk\(s\) were NOT translated/);
  const again = await translateDocument(src, ok, ja);
  assert.deepEqual([again.translated, again.reused, again.failed], [1, 1, 0]);
  assert.doesNotMatch(summary(again, ja), /NOT/);
});

test('documents: a blank line that the translator added does not break the next run', async () => {
  const dir = tmp();
  const src = join(dir, 'a.md');
  writeFileSync(src, 'One.\n\n```\na\n\nb\n```\n');
  await translateDocument(src, async () => ({ text: '一。\n\n補足。\n', status: 'ok' }), ja);
  assert.match(readFileSync(join(dir, 'a.ja.md'), 'utf8'), /\n一。\n補足。\n\n```\na\n\nb\n```\n$/);
  assert.equal((await translateDocument(src, ok, ja)).reused, 2);
});

test('documents: a source that changes during the run is translated again before anything is written; the file keeps its permissions', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp();
  const [src, out] = [join(dir, 'a.md'), join(dir, 'a.ja.md')];
  writeFileSync(src, 'Old.\n');
  writeFileSync(src, 'Same.\n\nOld.\n');
  const seen: string[] = [];
  const r = await translateDocument(src, async (t) => (seen.push(t), writeFileSync(src, 'Same.\n\nNew.\n'), ok(t)), ja);
  // What was translated before the change is not translated again.
  assert.deepEqual([r.status, seen], ['ok', ['Same.', 'Old.', 'New.']]);
  assert.match(readFileSync(out, 'utf8'), /訳:Same\.\n\n訳:New\./);
  const before = readFileSync(out, 'utf8');
  let n = 0;
  writeFileSync(src, 'Another text.\n');
  await assert.rejects(translateDocument(src, async (t) => (writeFileSync(src, `Text ${n++}.\n`), ok(t)), ja), /changed again and again/);
  assert.equal(readFileSync(out, 'utf8'), before);
  writeFileSync(src, 'New.\n');
  chmodSync(out, 0o600);
  await translateDocument(src, ok, ja);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.match(readFileSync(out, 'utf8'), /訳:New\./);
});

test('markdown: three backticks inside a line are a code span, not an open fence', () => {
  const text = '```foo``` is a code span.\n\nThis paragraph is translated.';
  assert.equal(chunks(text).length, 2);
  assert.ok(slots(parse(text, ja.labelPunct)).some((s) => s.src.includes('This paragraph')));
  assert.equal(chunks('```ts\na\n\nb\n```\n\nText.').length, 2);
});

function tool(over: Partial<ToolContext> = {}, ms = 0): ToolContext {
  return { entrance: 'stdio', language: async () => ja, translator: () => async (t) => (await sleep(ms), ok(t)), ...over };
}
const call = async (args: object, ctx: ToolContext) => (await callTool('translate_document', args, ctx)).content[0].text;

test('jobs: a result that no call has seen counts only while its files are as the run left them', async () => {
  const dir = tmp();
  const [src, out] = [join(dir, 'a.md'), join(dir, 'a.ja.md')];
  writeFileSync(src, 'Text.\n');
  // The translator waits until the call has its answer, so no speed of the computer matters.
  let open = () => {};
  const slow = { ...tool({ waitMs: 0 }), translator: () => async (t: string) => (await new Promise<void>((r) => (open = r)), ok(t)) };
  const unseen = async () => {
    assert.match(await call({ path: src }, slow), /^Not finished/);
    await until(() => String(open) !== '() => {}');
    open();
  };
  await unseen();
  await until(() => existsSync(out));
  rmSync(out);
  // The file is gone: a new run writes it again.
  assert.match(await call({ path: src }, tool()), /1 translated/);
  assert.ok(existsSync(out));
  // The language of the core changed: not the old answer.
  writeFileSync(src, 'Text, changed.\n');
  open = () => {};
  await unseen();
  await until(() => readFileSync(out, 'utf8').includes('訳:Text, changed.'));
  const de = generic('de', 'German');
  assert.match(await call({ path: src }, tool({ language: async () => de })), /a\.de\.md/);
  assert.ok(existsSync(join(dir, 'a.de.md')));
});

test('jobs: two sources with one output are two runs; unseen results take no place in the queue', async () => {
  const dir = tmp();
  const out = join(dir, 'same.md');
  for (const f of ['a', 'b']) writeFileSync(join(dir, `${f}.md`), `Text ${f}.\n`);
  const [a, b] = await Promise.all(['a', 'b'].map((f) => call({ path: join(dir, `${f}.md`), out, force: true }, tool({}, 20))));
  assert.ok(a.includes('1 translated') && b.includes('1 translated'), `${a} | ${b}`);
  assert.match(readFileSync(out, 'utf8'), /from b\.md.*\n訳:Text b\./);

  // The runs wait at a gate, so the test does not depend on the speed of the computer.
  let open = () => {};
  const gate = new Promise<void>((r) => (open = r));
  const held = tool({ waitMs: 0, translator: () => async (t) => (await gate, ok(t)) });
  for (let i = 0; i < 20; i++) {
    writeFileSync(join(dir, `n${i}.md`), 'Number.\n');
    assert.match(await call({ path: join(dir, `n${i}.md`) }, held), /^Not finished/);
  }
  writeFileSync(join(dir, 'more.md'), 'More.\n');
  assert.match(await call({ path: join(dir, 'more.md') }, held), /too many documents/);
  open();
  // All 20 end, and no call asks for their results.
  await until(() => existsSync(join(dir, 'n19.ja.md')));
  assert.match(await call({ path: join(dir, 'more.md') }, tool()), /1 translated/);
});

test('jobs: all messages of one request share one wait', async () => {
  const core = await startCore(config(), { log: () => {}, backend: backend(async (q: PieceRequest) => ({ text: `訳:${q.text}`, truncated: false })) });
  try {
    const waits: number[] = [];
    const dir = tmp();
    const msgs = ['a', 'b'].map((f, id) => (writeFileSync(join(dir, `${f}.md`), 'Text.\n'), { jsonrpc: '2.0', id: id + 1, method: 'tools/call', params: { name: 'translate_document', arguments: { path: join(dir, `${f}.md`) } } }));
    const real = Date.now;
    // The clock jumps by 44 s after the first document, so 1 s is left for the second one.
    const setT = globalThis.setTimeout;
    let jump = 0;
    Date.now = () => real() + jump;
    globalThis.setTimeout = ((f: () => void, ms: number, ...a: unknown[]) => (waits.push(ms), ms > 44_000 && ms <= 45_000 && (jump = 44_000), setT(f, ms, ...a))) as typeof setTimeout;
    try {
      const r = await fetch(`http://127.0.0.1:${core.port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${core.token}` }, body: JSON.stringify(msgs) });
      assert.equal(((await r.json()) as any[]).length, 2);
    } finally {
      Date.now = real;
      globalThis.setTimeout = setT;
    }
    const first = waits.findIndex((w) => w > 44_000 && w <= 45_000);
    const later = waits.slice(first + 1);
    assert.ok(first >= 0 && later.some((w) => w > 0 && w <= 1000) && !later.some((w) => w > 1000 && w <= 45_000), JSON.stringify(waits));
  } finally {
    core.close('test');
  }
});

test('numbers: the second try never costs the first translation, and none is made in vain', async () => {
  let calls = 0;
  const stalled = backend((q) => {
    calls++;
    return q.text.includes('`') ? new Promise((_, no) => q.signal!.addEventListener('abort', () => no(new Error('stopped')))) : Promise.resolve({ text: '六秒です。', truncated: false });
  });
  const cfg = config();
  const store = new Store(':memory:');
  const e = new Engine(cfg, store, stalled, () => {});
  const r = await e.translate({ text: 'It took 5.3 seconds.', deadlineMs: 2000 });
  assert.deepEqual([r.text, r.status, r.late, r.translated, calls], ['六秒です。', 'ok', 0, 1, 2]);
  // The first translation is stored when the wait ends.
  await until(() => e.queueLength === 0);
  assert.deepEqual([(await e.translate({ text: 'It took 5.3 seconds.' })).cached, calls], [1, 2]);
  // Another way of writing numbers: only the warning, no second call.
  let n = 0;
  const de = new Engine({ ...cfg, language: 'de' }, new Store(':memory:'), backend(async () => (n++, { text: 'Es dauerte 6,3 Sekunden.', truncated: false })), () => {});
  await de.translate({ text: 'It took 5.3 seconds.' });
  assert.equal(n, 1);
});

test('numbers: other ways of writing, names, links, ordinals, minutes', () => {
  const none: Array<[string, string]> = [
    ['It took 5.3 seconds for 1,234 files.', 'Es dauerte 5,3 Sekunden für 1.234 Dateien.'],
    ['1,234 files', '1 234 fichiers'],
    ['It costs $1.50.', '1.5ドルです。'],
    ['Use v2 and utf-8 with plamo-3.0 now.', '今すぐ使います。'],
    ['The 1st and the 22nd.', '最初と最後。'],
    ['See [the report](https://example.com/2025/7) or https://example.com/2024.', '報告書を見てください。'],
    ['The costs rose to 320千円.', '費用は32万円に増えました。'],
    ['5M tokens and $5m', '500万トークンと500万ドル'],
  ];
  for (const [src, out] of none) assert.deepEqual(missingNumbers(src, out), [], src);
  assert.deepEqual(missingNumbers('Wait 5m before the retry.', '6分待ちます。'), ['5']);
  assert.deepEqual(missingNumbers('It took ５.３ seconds.', '6.3秒です。'), ['5.3']);
  assert.deepEqual(protectNumbers('It took ５.３ seconds.', ['5.3']), { text: 'It took `５.３` seconds.', spans: ['５.３'] });
  assert.equal(protectNumbers('In [2025](https://e.com/2025) the 1st of 3.', ['2025', '3']).text, 'In [`2025`](https://e.com/2025) the 1st of `3`.');
  // A long text without spaces is no trap for the expressions.
  const t0 = Date.now();
  missingNumbers('1'.repeat(20_000) + ' ' + '1,234'.repeat(4_000) + ' ' + '7 '.repeat(4_000), '7'.repeat(20_000));
  assert.ok(Date.now() - t0 < 10_000, `${Date.now() - t0} ms`);
});

test('ja: English labels in title case or bold are translated, Japanese ones with a product name are not', () => {
  for (const t of ['Branch Name: 大阪中央支店', '**Unit: 万円**', 'Q1 Cost (東京中央支店)', 'For 大阪支店', 'From 東京中央支店', 'Branch: さくら支店', 'Sales of みなと店 (万円)', 'Costs for 設定', '*Unit: 万円*', 'Sales of のぞみ支店']) assert.ok(!ja.isMostlyTarget(t), t);
  for (const t of ['Claude: 設定画面', 'Orca: ステータス確認', 'Windows（推奨環境）', 'Sign in の手順', 'Log in の画面', '“Go to 設定” を押します。', 'Status: 作業が終わりました', 'A案 / B案', 'Out of Memory エラー', 'Index out of range 例外', 'Sign in のあとで', 'Log in してから', 'Python: 設定画面', 'Rust: ビルド手順']) assert.ok(ja.isMostlyTarget(t), t);
});

test('store: a second connection waits for a lock; cleared text that another reader holds is removed later', () => {
  const dir = tmp();
  const s = new Store(dir);
  for (let i = 0; i < 50; i++) s.put(`k${i}`, `SECRET-REPLY-${i}`, []);
  assert.equal(s.puts, 50);
  const all = () => Buffer.concat(['core.sqlite', 'core.sqlite-wal'].map((f) => join(dir, f)).filter(existsSync).map((f) => readFileSync(f)));
  const reader = new DatabaseSync(join(dir, 'core.sqlite'));
  reader.exec('BEGIN');
  reader.prepare('SELECT COUNT(*) FROM translation').get();
  s.clear();
  assert.equal(s.clearPending, true, 'the reader blocks the cleaning');
  reader.exec('COMMIT');
  reader.close();
  assert.equal(s.finishClear(), true);
  assert.equal(all().includes('SECRET-REPLY'), false);
  s.trim(10);
  assert.equal(s.puts, 0);
  s.close();
});

test('limits: a refusal without Retry-After counts too', async () => {
  const server = createServer((_q, res) => void res.writeHead(429).end('{}'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const dir = tmp();
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ backend: { type: 'openai-compatible', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: 'm' } }));
  const core = await startCore({ ...loadConfig({ SOLOMONS_RING_DATA: dir }), port: 0, commonGlossary: join(dir, 'no') }, { log: () => {}, env: {} });
  try {
    await core.engine.translate({ text: 'Hello there.' });
    assert.equal(core.store.eventSummary().today.rate_limit, 1);
  } finally {
    core.close('test');
    server.close();
  }
});

test('settings: a rejected value never appears in the problems, which go into the diagnostics', () => {
  const dir = tmp();
  const problems = (text: string) => (writeFileSync(join(dir, 'settings.json'), text), loadConfig({ SOLOMONS_RING_DATA: dir }).settingsProblems.join('\n'));
  const p = problems(JSON.stringify({ language: 'sk-SECRET!', backend: { type: 'openai-compatible', apiKeyEnv: 'sk-SECRET' } })) + problems(JSON.stringify({ backend: { type: 'sk-SECRET' } })) + problems('{"key": sk-SECRET}');
  assert.ok(p.includes('language') && p.includes('apiKeyEnv') && p.includes('not valid JSON'), p);
  assert.doesNotMatch(p, /SECRET/);
});

test('numbers: a lost minus sign is found, other hyphens are no signs', () => {
  const missing = (src: string, out: string) => missingNumbers(src, out);
  assert.deepEqual(missing('It is -5.3 degrees.', '気温は5.3度です。'), ['-5.3']);
  assert.deepEqual(missing('It fell to −12 (from 3).', '12まで下がりました（以前は3）。'), []);
  for (const out of ['気温は-5.3度です。', '気温は−5.3度です。', '気温は－５．３度です。', '気温はマイナス5.3度です。', '気温は氷点下5.3度です。', '▲5.3度です。']) {
    assert.deepEqual(missing('It is -5.3 degrees.', out), [], out);
  }
  // The word belongs to another number, or to this one.
  assert.deepEqual(missing('The balance was -5 dollars; the temperature fell.', '残高は5ドルで、気温は低下した。'), ['-5']);
  assert.deepEqual(missing('The balance was -5 dollars after costs decreased.', '費用が下がり残高は5ドルだった。'), ['-5']);
  assert.deepEqual(missing('It is -5 now, and the load fell.', '今は5で負荷が減った。'), ['-5']);
  for (const out of ['残高は5円不足していました。', '赤字は5円です。', '残高は5円の赤字です。', '5円減りました。', '5ポイント低下しました。', '残高はマイナス5円です。', '損失額は約5円です。']) assert.deepEqual(missing('The balance was -5 yen.', out), [], out);
  for (const [src, out] of [['The change is -5 dollars.', '-$5です。'], ['It is -5.3 degrees.', '気温は‐5.3度です。'], ['It costs -$5.30.', '-5.3ドルです。'], ['Steps `1`-3 are done.', '手順`1`〜3は完了です。'], ['See [v1](https://example.com)-3 here.', '[v1](https://example.com)〜3を見てください。']]) assert.deepEqual(missing(src, out), [], src);
  assert.deepEqual(missing('**-5.3** degrees', '**5.3**度'), ['-5.3']);
  assert.deepEqual(missing('It costs -$5.30.', '5.3ドルです。'), ['-5.30']);
  assert.deepEqual(missing('It set the load to -5.3.', '負荷を5.3にしました。'), ['-5.3']);
  assert.equal(protectNumbers('It costs -$5.30.', ['-5.30']).text, 'It costs `-$5.30`.');
  assert.deepEqual(missing('It went from -5 to 7.', '5から−7になりました。'), ['-5']);
  for (const src of ['Pages 3-5 are new.', 'On 2026-12-31 it ended.', 'Use a 10-20 split.']) {
    assert.deepEqual(missing(src, src.replaceAll('-', '〜')), [], src);
  }
  const p = protectNumbers('It is -5.3 degrees.', ['-5.3']);
  assert.deepEqual([p.text, p.spans], ['It is `-5.3` degrees.', ['-5.3']]);
});

test('documents: a code block that the translator leaves open never breaks the file', async () => {
  const dir = tmp();
  const [src, out] = [join(dir, 'a.md'), join(dir, 'a.ja.md')];
  writeFileSync(src, 'One.\n\nTwo.\n');
  const bad = async (text: string) => ({ text: text === 'One.' ? '訳\n```\nOne.' : `訳:${text}`, status: 'ok' });
  const r = await translateDocument(src, bad, ja);
  assert.deepEqual([r.failed, r.translated, r.status], [1, 1, 'partial']);
  // The next run finds both parts, keeps the good one and tries the other one again.
  const again = await translateDocument(src, ok, ja);
  assert.deepEqual([again.translated, again.reused], [1, 1]);
  assert.match(readFileSync(out, 'utf8'), /訳:One\.\n\n訳:Two\./);
});

test('documents: text directly behind a code block is translated, also when an older core copied it', async () => {
  const dir = tmp();
  const [src, out] = [join(dir, 'a.md'), join(dir, 'a.ja.md')];
  const text = '```sh\nls\n```\nThis lists the files.\n';
  writeFileSync(src, `${text}\n\`\`\`\nonly code\n\`\`\`\n`);
  const seen: string[] = [];
  const t = async (c: string) => (seen.push(c), { text: c.replace('This lists the files.', '訳:一覧。'), status: 'ok' });
  await translateDocument(src, t, ja);
  assert.deepEqual(seen, [text.trim()]);
  // As an older core left it: the whole part copied.
  writeFileSync(out, readFileSync(out, 'utf8').replace('訳:一覧。', 'This lists the files.'));
  const r = await translateDocument(src, t, ja);
  assert.deepEqual([r.translated, r.reused, readFileSync(out, 'utf8').includes('訳:一覧。')], [1, 1, true]);
});
