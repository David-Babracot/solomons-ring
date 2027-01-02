// Core 0.20.0: tokens by purpose, whole numbers in the check, and the document tool (text before a
// chunk, corrections by hand, pace of background work, long documents in the background).

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { startCore } from '../src/app.ts';
import type { Backend, PieceRequest } from '../src/backends/backend.ts';
import { createBackend } from '../src/backends/index.ts';
import { Store } from '../src/cache.ts';
import { missingNumbers, protectNumbers } from '../src/checks.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { matchChunks, translateDocument } from '../src/doc.ts';
import { ja } from '../src/languages/ja.ts';
import { callTool, type ToolContext } from '../src/mcp-protocol.ts';
import { Engine } from '../src/translate.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'sr-020-'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until something is true, however slow the computer is. */
const until = async (what: () => boolean) => {
  const end = Date.now() + 20_000;
  while (!what() && Date.now() < end) await sleep(5);
  // The run notes its result right after it wrote the file.
  await sleep(30);
};
function fake(answer: (req: PieceRequest) => string, over: Partial<Backend> = {}): Backend & { seen: PieceRequest[] } {
  const seen: PieceRequest[] = [];
  return {
    cacheId: 'fake|https://secret.example/v1',
    maxConcurrency: 1,
    remote: false,
    attempts: (f) => [f],
    warm() {},
    status: () => ({ type: 'fake', model: 'm1', base_url: 'https://secret.example/v1' }),
    async stop() {},
    stopSync() {},
    translate: async (req) => {
      seen.push(req);
      return { text: answer(req), truncated: false, inTokens: 10, outTokens: 1 };
    },
    seen,
    ...over,
  };
}
const config = (dataDir = tmp()): Config => ({ ...loadConfig({ SOLOMONS_RING_DATA: dataDir, SOLOMONS_RING_PLAMO_URL: 'http://127.0.0.1:1' }), port: 0, commonGlossary: join(dataDir, 'none.txt'), userGlossary: join(dataDir, 'none.txt') });
const engineOf = (b: Backend) => new Engine(config(), new Store(':memory:'), b, () => {});

test('tokens by purpose: each request counts for what it was for, without a server address', async () => {
  const cfg = config();
  const backend = fake((r) => `訳:${r.text}`);
  const core = await startCore(cfg, { log: () => {}, backend });
  const auth = { Authorization: `Bearer ${core.token}`, 'Content-Type': 'application/json' };
  const post = async (path: string, body: unknown, headers: Record<string, string> = auth) => {
    const r = await fetch(`http://127.0.0.1:${core.port}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: r.status, json: (await r.json()) as any };
  };
  try {
    await post('/translate', { text: 'A chat reply.', session: 's1' });
    await post('/translate', { text: 'A test.' });
    await post('/translate', { text: 'A document part.', session: 'document', kind: 'document' });
    await post('/translate', { text: 'A card of another program.', session: 'argus', kind: 'document' });
    await post('/translate/items', { items: ['Which one?'], session: 's1' });
    await post('/translate/items', { items: ['A panel text.'], session: 'setup-panel' });
    await post('/translate/items', { items: ['An explanation.'], session: 'translation-check', store: false });
    const file = join(tmp(), 'a.md');
    writeFileSync(file, 'From the tool.\n');
    await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'translate_document', arguments: { path: file } } });
    const claude = { engine: 'claude-code/sonnet', in_tokens: 5, out_tokens: 500, cache_read: 2000, cache_write: 200 };
    assert.equal((await post('/tokens', claude)).status, 200);
    // A run that was stopped told no numbers.
    assert.equal((await post('/tokens', { engine: 'claude-code/sonnet' })).status, 200);

    const h = (await (await fetch(`http://127.0.0.1:${core.port}/health`, { headers: auth })).json()) as any;
    const rows = h.token_use.today.map((r: any) => [r.purpose, r.claude, r.calls, r.in_tokens, r.cache_read, r.uncounted]);
    assert.deepEqual(rows.sort(), [['chat', false, 1, 10, 0, 0], ['check', false, 1, 10, 0, 0], ['check', true, 2, 5, 2000, 1], ['document', false, 2, 20, 0, 0], ['other', false, 3, 30, 0, 0], ['question', false, 1, 10, 0, 0]]);
    assert.deepEqual(h.token_use.last_7_days, h.token_use.today);
    // The numbers of the translator alone, as before.
    assert.deepEqual([h.tokens.today.calls, h.tokens.today.in_tokens, h.tokens.today.out_tokens], [8, 80, 8]);
    assert.ok(!JSON.stringify(h.token_use).includes('secret'));

    // The report: only with the token, only this engine, whole and sane numbers.
    assert.equal((await post('/tokens', claude, { 'Content-Type': 'application/json' })).status, 401);
    assert.deepEqual(await post('/tokens', { ...claude, engine: 'private text' }), { status: 400, json: { error: 'bad-engine' } });
    for (const bad of [{ in_tokens: -1 }, { out_tokens: 1.5 }, { cache_read: '3' }, { cache_write: null }]) assert.deepEqual(await post('/tokens', { ...claude, ...bad }), { status: 400, json: { error: 'bad-tokens' } });
    assert.equal((await post('/tokens', null)).status, 400);
  } finally {
    core.close('test');
  }
  const db = new DatabaseSync(join(cfg.dataDir, 'core.sqlite'));
  const engines = (db.prepare('SELECT DISTINCT engine FROM token_use ORDER BY engine').all() as any[]).map((r) => r.engine);
  db.close();
  assert.deepEqual(engines, ['claude-code/sonnet', 'fake/m1']);
});

test('tokens: the numbers of an older core stay in their table and count as unknown', () => {
  const dir = tmp();
  new Store(dir).close();
  const now = new Date(2026, 11, 31, 12);
  const db = new DatabaseSync(join(dir, 'core.sqlite'));
  db.exec("INSERT INTO usage VALUES ('2026-12-31', 'old|x', 3, 30, 3, 0), ('2026-12-26', 'old|x', 1, 7, 1, 1), ('2026-12-10', 'old|x', 1, 100, 1, 0)");
  db.close();
  const s = new Store(dir);
  s.tokens({ purpose: 'chat', engine: 'a/b', inTokens: 5, outTokens: 1 }, now);
  const sum = s.tokenSummary(now);
  assert.deepEqual(sum.today.map((r) => [r.purpose, r.calls, r.in_tokens]), [['unknown', 3, 30], ['chat', 1, 5]]);
  assert.deepEqual(sum.last_7_days.map((r) => [r.purpose, r.in_tokens, r.uncounted]), [['unknown', 37, 1], ['chat', 5, 0]]);
  assert.deepEqual(sum.last_30_days.map((r) => r.in_tokens), [137, 5]);
  assert.deepEqual([s.usageSummary(now).today.calls, s.usageSummary(now).last_30_days.days], [4, 3]);
  s.close();
  const again = new DatabaseSync(join(dir, 'core.sqlite'), { readOnly: true });
  assert.equal((again.prepare('SELECT COUNT(*) AS n FROM usage').get() as any).n, 3, 'the old table is only read');
  again.close();
});

test('tokens: a request that joins a running piece adds nothing; the first purpose counts', async () => {
  const store = new Store(':memory:');
  const b = fake((r) => `訳:${r.text}`);
  const slow: Backend = { ...b, translate: async (r) => (await sleep(30), b.translate(r)) };
  const e = new Engine(config(), store, slow, () => {});
  e.prefetch({ text: 'Shared text.\n\n', session: 's', purpose: 'chat' });
  await e.translate({ text: 'Shared text.', session: 's', purpose: 'question' });
  assert.deepEqual(store.tokenSummary().today.map((r) => [r.purpose, r.calls]), [['chat', 1]]);
});

test('numbers: whole numbers must be in the translation; large, scaled and reformatted ones may change', () => {
  const missing = (src: string, out: string) => missingNumbers(src, out);
  assert.deepEqual(missing('It took 5.3 seconds.', '6.3秒かかりました。'), ['5.3']);
  assert.deepEqual(missing('It took 5.3 seconds.', '15.3秒かかりました。'), ['5.3']);
  assert.deepEqual(missing('It took 5 seconds.', '15秒かかりました。'), ['5']);
  assert.deepEqual(missing('It took 5 seconds.', '5.3秒かかりました。'), ['5']);
  for (const [src, out] of [
    ['It took 5.3 seconds.', '5.3秒かかりました。'],
    ['At least 2 to 3 million tokens.', '少なくとも200万〜300万トークン。'],
    ['184,000 characters and 75.5 million tokens', '18万4000文字と7,550万トークン'],
    ['1,234 files and 5.0% more', '1234ファイル、5％増'],
    ['On 2026-12-01 at 09:00.', '2026年12月1日の9時。'],
    ['Version 0.19.1 of 3 parts, step 2.', 'バージョン0.19.1は3部構成、手順2。'],
    ['Lists 1, 2, 3.', '一覧１、２、３。'],
    ['It grew by .5 points.', '0.5ポイント増えました。'],
  ]) assert.deepEqual(missing(src, out), [], src);
});

test('numbers: a missing number brings one more try with the number in backticks; the better result stays', async () => {
  const b = fake((r) => (r.text.includes('`5.3`') ? '`5.3`秒、`npm test`、2,200件。' : '6.3秒、`npm test`、2,200件。'));
  const r = await engineOf(b).translate({ text: 'It took 5.3 seconds with `npm test` and 2,200 items.', before: 'We measured it.', kind: 'document' });
  assert.deepEqual([r.text, r.status], ['5.3秒、`npm test`、2,200件。', 'ok']);
  // Only the missing number is protected, and the context stays the same.
  assert.deepEqual(b.seen.map((s) => s.text), ['It took 5.3 seconds with `npm test` and 2,200 items.', 'It took `5.3` seconds with `npm test` and 2,200 items.']);
  assert.equal(b.seen[0].context, b.seen[1].context);
  // A number that is also a code span of the text keeps its backticks.
  assert.deepEqual(protectNumbers('Port `80` or 80, and 1,234 or v2.', ['80', '1234', '2']), { text: 'Port `80` or 80, and `1,234` or v2.', spans: ['1,234'] });
  // A false alarm: one more call, the first result, no mark.
  const d = fake((q) => (q.text.includes('`') ? '二回目。' : '一回目。'));
  const f = await engineOf(d).translate({ text: 'It runs 1 time.' });
  assert.deepEqual([f.text, f.status, d.seen.length], ['一回目。', 'ok', 2]);
  // The second try fails: the first result stays.
  let n = 0;
  const g = fake(() => '6.3秒。', { translate: async () => { if (n++) throw new Error('down'); return { text: '6.3秒。', truncated: false }; } });
  assert.deepEqual([(await engineOf(g).translate({ text: 'It took 5.3 seconds.' })).text, n], ['6.3秒。', 2]);
});

test('documents: each chunk gets the end of the English text before it, code does not count', async () => {
  const dir = tmp();
  const src = join(dir, 'plan.md');
  writeFileSync(src, '# Plan\n\nThe backup runs at night.\n\n```\ncode\n```\n\nIt stops when the disk is full.\n\n| Step | Result |\n|---|---|\n| Start | Done |\n\nThe end.\n');
  const got: Array<[string, string]> = [];
  await translateDocument(src, async (text, _cwd, before) => (got.push([text.split('\n')[0], before]), { text: `訳:${text}`, status: 'ok' }), ja);
  assert.deepEqual(got, [
    ['# Plan', ''],
    ['The backup runs at night.', 'Plan'],
    ['It stops when the disk is full.', 'The backup runs at night.'],
    ['| Step | Result |', 'It stops when the disk is full.'],
    ['The end.', 'It stops when the disk is full.'],
  ]);
  // The translator gets it as context, and it is part of the stored translation's key.
  const b = fake((r) => `訳:${r.text}`);
  const e = engineOf(b);
  await e.translate({ text: 'It stops.', before: 'The backup runs at night.', kind: 'document' });
  await e.translate({ text: 'It stops.', before: 'The music plays.', kind: 'document' });
  assert.ok(b.seen[0].context.includes('"The backup runs at night."'));
  assert.equal(b.seen.length, 2);
});

test('documents: identical paragraphs keep their own corrections by hand, also after a change around them', async () => {
  assert.deepEqual(matchChunks(['a', 'x', 'a'], ['a', 'x', 'a']), [0, 1, 2]);
  assert.deepEqual(matchChunks(['a', 'x', 'a'], ['n', 'a', 'x', 'y', 'a']), [undefined, 0, 1, undefined, 2]);
  assert.deepEqual(matchChunks(['a', 'b', 'c'], ['c', 'a', 'b']), [2, 0, 1]);
  assert.deepEqual(matchChunks([], ['a']), [undefined]);

  const dir = tmp();
  const src = join(dir, 'a.md');
  const out = join(dir, 'a.ja.md');
  const tr = async (text: string) => ({ text: `訳:${text}`, status: 'ok' });
  writeFileSync(src, 'First:\n\nDone.\n\nSecond:\n\nDone.\n');
  await translateDocument(src, tr, ja);
  const parts = readFileSync(out, 'utf8').split('\n\n');
  parts[1] = '一つ目は完了。';
  parts[3] = '二つ目は完了。\n';
  writeFileSync(out, parts.join('\n\n'));
  writeFileSync(src, 'New.\n\nFirst:\n\nDone.\n\nSecond:\n\nDone.\n\nDone.\n');
  const r = await translateDocument(src, tr, ja);
  assert.deepEqual(readFileSync(out, 'utf8').trim().split('\n').slice(1).join('\n').split('\n\n'), ['訳:New.', '訳:First:', '一つ目は完了。', '訳:Second:', '二つ目は完了。', '訳:Done.']);
  assert.deepEqual([r.reused, r.translated], [4, 2]);
});

test('documents: a translated file that changes during the run is not overwritten', async () => {
  const dir = tmp();
  const src = join(dir, 'a.md');
  const out = join(dir, 'a.ja.md');
  writeFileSync(src, 'One.\n\nTwo.\n');
  const tr = async (text: string) => ({ text: `訳:${text}`, status: 'ok' });
  await translateDocument(src, tr, ja);
  writeFileSync(src, 'One.\n\nTwo.\n\nThree.\n');
  const edit = async (text: string) => {
    writeFileSync(out, readFileSync(out, 'utf8').replace('訳:One.', '手直し。'));
    return tr(text);
  };
  await assert.rejects(translateDocument(src, edit, ja), /was changed while the document was translated/);
  assert.ok(readFileSync(out, 'utf8').includes('手直し。'));
  // Also a file that appears during a first run.
  writeFileSync(join(dir, 'b.md'), 'One.\n');
  await assert.rejects(translateDocument(join(dir, 'b.md'), async (t) => (writeFileSync(join(dir, 'b.ja.md'), '人の文書'), tr(t)), ja), /was changed/);
  assert.equal(readFileSync(join(dir, 'b.ja.md'), 'utf8'), '人の文書');
  await translateDocument(src, tr, ja);
  assert.ok(readFileSync(out, 'utf8').includes('手直し。') && readFileSync(out, 'utf8').includes('訳:Three.'));
});

test('pace: background work waits when the last minute was busy, a chat reply does not', async () => {
  const b = fake((r) => `訳:${r.text}`, { backgroundPerMinute: 3 });
  const e = engineOf(b);
  // The clock stands still until the test moves it: no speed of the computer matters.
  const real = Date.now;
  let at = real();
  Date.now = () => at;
  try {
    const doc = e.translate({ text: 'One.\n\nTwo.\n\nThree.\n\nFour.', kind: 'document', background: true, deadlineMs: 600_000 });
    const turns = async (done: () => boolean) => {
      for (let i = 0; i < 2000 && !done(); i++) await sleep(5);
    };
    await turns(() => b.seen.length >= 3);
    await sleep(50);
    assert.equal(b.seen.length, 3, 'the fourth piece waits');
    await e.translate({ text: 'A chat reply.', session: 's' });
    assert.equal(b.seen.length, 4, 'the chat reply went ahead');
    at += e.paceWindowMs + 10;
    // A new request looks at the queue again, as the timer does after the window.
    await e.translate({ text: 'Another chat reply.', session: 's' });
    assert.equal((await doc).status, 'ok');
    assert.equal(b.seen.at(-1)!.text, 'Four.');
  } finally {
    Date.now = real;
  }
});

test('pace: the waiting background work goes on by itself when the minute is over', async () => {
  const b = fake((r) => `訳:${r.text}`, { backgroundPerMinute: 1 });
  const e = engineOf(b);
  e.paceWindowMs = 100;
  // No other request wakes the queue: only its own timer does.
  assert.equal((await e.translate({ text: 'One.\n\nTwo.\n\nThree.', kind: 'document', background: true, deadlineMs: 60_000 })).status, 'ok');
  assert.equal(b.seen.length, 3);
});

test('pace: only the PLaMo API outside this PC; each refusal is counted', async () => {
  // Through `createBackend`, as the core does it: its gate must pass on both properties (the live
  // test of 2026-12-31 found that it did not).
  const cfg = (baseUrl: string, model: string): Config => {
    const dir = tmp();
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ remoteAllowed: ['https://api.example'], backend: { type: 'openai-compatible', baseUrl, model } }));
    return { ...loadConfig({ SOLOMONS_RING_DATA: dir }), port: 0, commonGlossary: join(dir, 'none.txt'), userGlossary: join(dir, 'none.txt') };
  };
  const pace = (u: string, m: string) => createBackend(cfg(u, m), {}, () => {}).backgroundPerMinute;
  assert.equal(pace('https://api.example/v1', 'plamo-3.0-translate-trial'), 60);
  assert.equal(pace('http://127.0.0.1:9/v1', 'plamo-3.0-translate-trial'), undefined);
  assert.equal(pace('https://api.example/v1', 'other'), undefined);
  let n = 0;
  const server = createServer((_q, res) => {
    if (n++ === 0) return void res.writeHead(429, { 'Retry-After': '0' }).end('{}');
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: '訳です。' }, finish_reason: 'stop' }] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const core = await startCore(cfg(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, 'm'), { log: () => {}, env: {} });
  try {
    await core.engine.translate({ text: 'Hello there.' });
    const ev = core.store.eventSummary();
    assert.deepEqual([ev.today.rate_limit, ev.last_7_days.rate_limit], [1, 1]);
  } finally {
    core.close('test');
    server.close();
  }
});

test('long documents: a call answers in time, the next call gets the result, one document at a time', async () => {
  const dir = tmp();
  const a = join(dir, 'a.md');
  const b = join(dir, 'b.md');
  writeFileSync(a, 'One.\n\nTwo.\n\nThree.\n');
  writeFileSync(b, 'Other.\n');
  let active = 0;
  let most = 0;
  const order: string[] = [];
  const ctx: ToolContext = {
    entrance: 'http',
    waitMs: 0,
    language: async () => ja,
    translator: () => async (text) => {
      most = Math.max(most, ++active);
      order.push(text);
      await sleep(50);
      active--;
      return { text: `訳:${text}`, status: 'ok' };
    },
  };
  const [first, other] = await Promise.all([callTool('translate_document', { path: a }, ctx), callTool('translate_document', { path: b }, ctx)]);
  assert.equal(first.isError, false);
  assert.match(first.content[0].text, /^Not finished yet: (?:\d of 3 chunks are done|the document waits for another one).*Call translate_document again with the same arguments/);
  assert.match(other.content[0].text, /^Not finished yet: the document waits for another one/);
  assert.match((await callTool('translate_document', { path: a, force: true }, ctx)).content[0].text, /is being translated now/);
  await until(() => existsSync(join(dir, 'b.ja.md')));
  // Both ended while nobody waited: the next call gets the result, and nothing runs again.
  assert.match((await callTool('translate_document', { path: a }, ctx)).content[0].text, /3 chunks, 3 translated/);
  assert.match((await callTool('translate_document', { path: b }, ctx)).content[0].text, /1 chunks, 1 translated/);
  assert.deepEqual([order, most], [['One.', 'Two.', 'Three.', 'Other.'], 1]);
  // A later call is a new run.
  assert.match((await callTool('translate_document', { path: a }, { ...ctx, waitMs: 60_000 })).content[0].text, /3 kept from the last run/);

  // The document changed after the run ended unseen: a new run, not the old answer.
  writeFileSync(b, 'Other, changed.\n\nMore.\n\nAnd more.\n');
  assert.match((await callTool('translate_document', { path: b }, ctx)).content[0].text, /^Not finished yet/);
  await until(() => readFileSync(join(dir, 'b.ja.md'), 'utf8').includes('訳:And more.'));
  writeFileSync(b, 'Again changed.\n');
  const patient = { ...ctx, waitMs: 60_000 };
  assert.match((await callTool('translate_document', { path: b }, patient)).content[0].text, /1 chunks, 1 translated/);

  // A failed run does not block the next document.
  const bad: ToolContext = { ...patient, translator: () => async () => { throw new Error('the core stopped'); } };
  writeFileSync(a, 'New text.\n');
  const f = await callTool('translate_document', { path: a }, bad);
  assert.deepEqual([f.isError, f.content[0].text], [true, 'the core stopped']);
  assert.equal((await callTool('translate_document', { path: a }, patient)).isError, false);
});

// Core 0.22.1: on 2027-01-02 a document still said 「6.3秒」, because its stored row was older than the second try.
test('numbers: a stored translation of an older core without a number is made again, once', async () => {
  const src = 'It took 5.3 seconds.';
  const store = new Store(':memory:');
  const first = new Engine(config(), store, fake(() => '6.3秒。'), () => {});
  await first.translate({ text: src });
  // The same row as a core before the second try wrote it: no note in `meta`.
  const db = (store as unknown as { db: DatabaseSync }).db;
  db.exec("UPDATE translation SET meta = json_remove(meta, '$.numbersTried')");
  let calls = 0;
  const e = new Engine(config(), store, fake((r) => (calls++, r.text.includes('`5.3`') ? '`5.3`秒。' : '6.3秒。')), () => {});
  for (let i = 0; i < 2; i++) assert.deepEqual([(await e.translate({ text: src })).text, calls], ['5.3秒。', 2]);
  // A translator that never gives the number is asked once, not at each request.
  let n = 0;
  const never = new Engine(config(), new Store(':memory:'), fake(() => (n++, '6.3秒。')), () => {});
  for (let i = 0; i < 3; i++) assert.equal((await never.translate({ text: src })).text, '6.3秒。');
  assert.equal(n, 2);
});
