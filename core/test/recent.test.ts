// Core 0.18.0: recent chat translations in memory for the translation check of the panel
// (DESIGN-translation-check.md version 3, section 5), and translation without storing.

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startCore, type Core } from '../src/app.ts';
import { Store } from '../src/cache.ts';
import type { Backend, PieceRequest, Translation } from '../src/backends/backend.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { parse, roleOf } from '../src/markdown.ts';
import { ja } from '../src/languages/ja.ts';
import { folderLabel, RecentStore, type RecentPiece } from '../src/recent.ts';
import { endsWithQuestion } from '../src/translate.ts';

const fake = (over: Partial<Backend> = {}): Backend => ({
  cacheId: 'fake|recent',
  maxConcurrency: 1,
  remote: false,
  attempts: (f) => [f],
  warm() {},
  status: () => ({ type: 'fake' }),
  async stop() {},
  stopSync() {},
  translate: async (req: PieceRequest): Promise<Translation> => ({ text: `訳:${req.text}`, truncated: false }),
  ...over,
});

async function start(backend: Backend, over: Partial<Config> = {}): Promise<{ core: Core; cfg: Config }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'sr-recent-'));
  const cfg: Config = { ...loadConfig({ SOLOMONS_RING_DATA: dataDir }), port: 0, commonGlossary: join(dataDir, 'none.txt'), ...over };
  const core = await startCore(cfg, { log: () => {}, backend });
  return { core, cfg };
}

function call(port: number, method: string, path: string, token?: string, body?: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: `127.0.0.1:${port}`, 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

const piece = (src: string, out = `訳:${src}`): RecentPiece => ({ id: 'p1', src, before: '', form: 'polite', role: 'prose', out, status: 'translated' });

test('recent store: limits per session and in total, whole records only, expiry, clear', () => {
  let now = 1_000;
  const s = new RecentStore({ maxRecords: 3, maxChars: 100, perSession: 2, ttlMs: 1_000 }, () => now);
  const add = (session: string, src = 'Hi.') => s.add({ session, folder: 'proj', status: 'ok', pieces: [piece(src)] });
  add('a');
  add('a');
  add('a');
  // At most 2 records per session: the oldest of session a left.
  assert.equal(s.list().filter((r) => r.session === 'a').length, 2);
  add('b');
  add('c');
  // At most 3 records in total, newest first.
  assert.deepEqual(s.list().map((r) => r.session), ['c', 'b', 'a']);
  // A record larger than the whole limit is not kept, and keeps nothing else out.
  assert.equal(add('d', 'x'.repeat(200)), undefined);
  assert.equal(s.size, 3);
  // The list holds no full text, only the start of the first piece.
  const id = add('e', 'A'.repeat(90).slice(0, 40))!;
  assert.equal(s.list()[0].first, `訳:${'A'.repeat(40)}`);
  assert.equal(s.get(id)!.pieces[0].out, `訳:${'A'.repeat(40)}`);
  now += 2_000;
  assert.equal(s.size, 0);
  assert.equal(s.get(id), undefined);
  add('f');
  assert.equal(s.clear(), 1);
  assert.equal(s.size, 0);
});

test('roles and folder labels', () => {
  const lines = parse('# Title\n\nA sentence.\n\n- item one\n\n> quoted text\n\n| Name | Note |\n|---|---|\n| one | two |', ja.labelPunct);
  const roles = lines.filter((l) => l.some((p) => typeof p !== 'string')).map(roleOf);
  assert.deepEqual(roles, ['heading', 'prose', 'list', 'quote', 'table', 'table']);
  assert.equal(folderLabel('C:\\Users\\x\\Antigravity\\proj\\'), 'proj');
  assert.equal(folderLabel('/home/x/proj'), 'proj');
  assert.equal(folderLabel(undefined), '');
});

test('recent: chat replies of the relay are recorded with their pieces; other requests are not', async () => {
  const { core } = await start(fake());
  try {
    const t = core.token;
    const text = '## Result\n\nThe reader opens files quickly.\n\nこれはもう日本語の文で、Orca を使います。\n\n- Second item here.';
    await call(core.port, 'POST', '/translate', t, { text, session: 'chat-1', cwd: 'C:\\work\\proj' });
    // Not recorded: no session, a document, question cards, prefetch.
    await call(core.port, 'POST', '/translate', t, { text: 'No session.' });
    await call(core.port, 'POST', '/translate', t, { text: 'A document.', session: 'argus', kind: 'document' });
    await call(core.port, 'POST', '/translate/items', t, { items: ['Card text.'], session: 'chat-1' });
    await call(core.port, 'POST', '/prefetch', t, { text: 'Prefetched.', session: 'chat-1' });
    const list = await call(core.port, 'GET', '/recent', t);
    assert.equal(list.status, 200);
    assert.equal(list.json.records.length, 1);
    const r0 = list.json.records[0];
    // The first line is the translation that the user read (UX review of 2026-12-22).
    assert.deepEqual([r0.session, r0.folder, r0.status, r0.first], ['chat-1', 'proj', 'ok', '訳:Result']);
    assert.equal(r0.text, undefined);
    const rec = await call(core.port, 'GET', `/recent/${r0.id}`, t);
    assert.equal(rec.status, 200);
    const pieces = rec.json.pieces.map((p: RecentPiece) => [p.id, p.role, p.status, p.src, p.out]);
    assert.deepEqual(pieces, [
      ['p1', 'heading', 'translated', 'Result', '訳:Result'],
      ['p2', 'prose', 'translated', 'The reader opens files quickly.', '訳:The reader opens files quickly.'],
      // Already in the target language: recorded, but not for the check.
      ['p3', 'prose', 'skipped', 'これはもう日本語の文で、Orca を使います。', 'これはもう日本語の文で、Orca を使います。'],
      ['p4', 'list', 'translated', 'Second item here.', '訳:Second item here.'],
    ]);
    // The text before goes along: the heading is the text before the paragraph.
    assert.equal(rec.json.pieces[1].before, 'Result');
    // A second translation of the same text comes from the cache.
    await call(core.port, 'POST', '/translate', t, { text, session: 'chat-1', cwd: 'C:\\work\\proj' });
    const again = await call(core.port, 'GET', `/recent/${(await call(core.port, 'GET', '/recent', t)).json.records[0].id}`, t);
    assert.deepEqual(again.json.pieces.map((p: RecentPiece) => p.status), ['cached', 'cached', 'skipped', 'cached']);
    assert.equal((await call(core.port, 'GET', '/recent/unknown', t)).status, 404);
    // The cache clear empties the records too.
    await call(core.port, 'POST', '/cache/clear', t, {});
    assert.equal((await call(core.port, 'GET', '/recent', t)).json.records.length, 0);
  } finally {
    core.close('test');
  }
});

test('recent: pieces that stayed English are recorded as not shown, failed or late', async () => {
  // "FAIL" gives an empty result (a hard failure); "SLOW" answers after the deadline.
  const backend = fake({
    translate: async (req) => {
      if (req.text.includes('FAIL')) return { text: '', truncated: false };
      if (req.text.includes('SLOW')) await new Promise((r) => setTimeout(r, 400));
      return { text: `訳:${req.text}`, truncated: false };
    },
  });
  const { core } = await start(backend, { maxPieceChars: 30 });
  try {
    const t = core.token;
    // One long paragraph in two pieces, the second of which fails: the whole slot stays English.
    // The translator works on one piece at a time, so the slow piece comes last.
    const text = 'This first sentence is fine. This one will FAIL now.\n\nThe last line.\n\nA SLOW sentence.';
    const r = await call(core.port, 'POST', '/translate', t, { text, session: 'chat-2', deadline_ms: 200 });
    assert.equal(r.json.status, 'partial');
    const id = (await call(core.port, 'GET', '/recent', t)).json.records[0].id;
    const rec = (await call(core.port, 'GET', `/recent/${id}`, t)).json;
    assert.deepEqual(
      rec.pieces.map((p: RecentPiece) => [p.status, p.out === p.src]),
      [
        ['not-shown', true],
        ['failed', true],
        ['translated', false],
        ['late', true],
      ],
    );
    // A request whose every slot stayed English returned the English text: nothing counts as shown.
    await call(core.port, 'POST', '/translate', t, { text: 'Only FAIL here.', session: 'chat-2' });
    const id2 = (await call(core.port, 'GET', '/recent', t)).json.records[0].id;
    const rec2 = (await call(core.port, 'GET', `/recent/${id2}`, t)).json;
    assert.deepEqual([rec2.status, rec2.pieces[0].status], ['unavailable', 'failed']);
    // The list counts only shown pieces.
    assert.equal((await call(core.port, 'GET', '/recent', t)).json.records[0].shown, 0);
  } finally {
    core.close('test');
  }
});

test('recent: the token is required always, also with auth "transition"', async () => {
  const { core } = await start(fake(), { auth: 'transition' });
  try {
    await call(core.port, 'POST', '/translate', core.token, { text: 'Hello there.', session: 'chat-3' });
    // Other requests still work without a token in transition mode.
    assert.equal((await call(core.port, 'GET', '/stats')).status, 200);
    assert.equal((await call(core.port, 'GET', '/recent')).status, 401);
    assert.equal((await call(core.port, 'GET', '/recent/abc')).status, 401);
    assert.equal((await call(core.port, 'GET', '/recent', '0'.repeat(64))).status, 401);
    assert.equal((await call(core.port, 'GET', '/recent', core.token)).status, 200);
    // Counts come only from the plugin, which always has the token.
    assert.equal((await call(core.port, 'POST', '/events', undefined, { counts: { check_done: 1 } })).status, 401);
    // A chat without the token is translated, but it does not enter the list of the check.
    const r = await call(core.port, 'POST', '/translate', undefined, { text: 'From an old relay.', session: 'chat-4' });
    assert.deepEqual([r.status, r.json.text], [200, '訳:From an old relay.']);
    assert.deepEqual((await call(core.port, 'GET', '/recent', core.token)).json.records.map((x: { session: string }) => x.session), ['chat-3']);
  } finally {
    core.close('test');
  }
});

test('translate/items with store: false: nothing read from or written to the cache; refused for a remote translator', async () => {
  let calls = 0;
  const { core } = await start(fake({ translate: async (req) => (calls++, { text: `訳:${req.text}`, truncated: false }) }));
  try {
    const t = core.token;
    const body = { items: ['An explanation of the check.'], session: 'check', store: false };
    const a = await call(core.port, 'POST', '/translate/items', t, body);
    assert.deepEqual([a.status, a.json.items[0].text, a.json.items[0].translated], [200, '訳:An explanation of the check.', true]);
    // Not stored: the same text is translated again, and the statistics have no request.
    await call(core.port, 'POST', '/translate/items', t, body);
    assert.equal(calls, 2);
    assert.equal((await call(core.port, 'GET', '/stats', t)).json.requests, 0);
    // A stored translation is not read either.
    await call(core.port, 'POST', '/translate/items', t, { ...body, store: true });
    assert.equal(calls, 3);
    await call(core.port, 'POST', '/translate/items', t, body);
    assert.equal(calls, 4);
  } finally {
    core.close('test');
  }
  const remote = await start(fake({ remote: true }));
  try {
    const r = await call(remote.core.port, 'POST', '/translate/items', remote.core.token, { items: ['Text.'], store: false });
    assert.deepEqual([r.status, r.json.error], [400, 'store-false-remote']);
  } finally {
    remote.core.close('test');
  }
});

test('events (0.18.1): text blocks, blocks that end with a question, question cards, and the counts of the plugin', async () => {
  const { core } = await start(fake());
  try {
    const t = core.token;
    await call(core.port, 'POST', '/translate', t, { text: 'I changed the file.\n\nDo you want me to push it?', session: 'chat-e' });
    await call(core.port, 'POST', '/translate', t, { text: 'All tests pass.', session: 'chat-e' });
    // Not chat blocks: no session, a document.
    await call(core.port, 'POST', '/translate', t, { text: 'Shall I go on?' });
    await call(core.port, 'POST', '/translate', t, { text: 'A document?', session: 'argus', kind: 'document' });
    // A question card of a chat counts; the panel's own texts do not.
    await call(core.port, 'POST', '/translate/items', t, { items: ['Which option?'], session: 'chat-e' });
    await call(core.port, 'POST', '/translate/items', t, { items: ['Panel text.'], session: 'setup-panel' });
    await call(core.port, 'POST', '/translate/items', t, { items: ['An explanation.'], session: 'translation-check', store: false });
    assert.equal((await call(core.port, 'POST', '/events', t, { counts: { check_done: 1, finding_other: 2 } })).status, 200);
    // Only known kinds and sane numbers.
    assert.equal((await call(core.port, 'POST', '/events', t, { counts: { anything: 1 } })).status, 400);
    assert.equal((await call(core.port, 'POST', '/events', t, { counts: { check_done: -1 } })).status, 400);
    assert.equal((await call(core.port, 'POST', '/events', t, { counts: 'x' })).status, 400);
    for (const body of [null, [], 7, 'x', {}]) assert.deepEqual(await call(core.port, 'POST', '/events', t, body), { status: 400, json: { error: 'counts-required' } });
    // One bad count refuses the whole report, and the answer repeats nothing of it.
    assert.deepEqual(await call(core.port, 'POST', '/events', t, { counts: { check_done: 5, 'private text': 1 } }), { status: 400, json: { error: 'bad-count' } });
    // A text that must not be stored is no question card either.
    await call(core.port, 'POST', '/translate/items', t, { items: ['Another text.'], session: 'chat-e', store: false });
    assert.equal((await call(core.port, 'POST', '/events', undefined, { counts: { check_done: 1 } })).status, 401);
    const h = await call(core.port, 'GET', '/health', t);
    assert.deepEqual(h.json.events.today, { block: 2, block_question: 1, card: 1, check_done: 1, finding_other: 2 });
    assert.deepEqual(h.json.events.last_30_days, h.json.events.today);
    assert.equal(h.json.events.days, 1);
    // The open health shows no counts.
    assert.equal((await call(core.port, 'GET', '/health')).json.events, undefined);
  } finally {
    core.close('test');
  }
});

test('a text ends with a question when its last piece with letters does', () => {
  assert.equal(endsWithQuestion(['I changed it.', 'Do you want me to push it?']), true);
  assert.equal(endsWithQuestion(['**Shall I commit?**']), true);
  assert.equal(endsWithQuestion(['Should I go on? The tests pass.']), false);
  assert.equal(endsWithQuestion(['Do you agree?', '`git push`?', 'Done.']), false);
  assert.equal(endsWithQuestion([]), false);
});

test('recent: a translation that runs during a clear does not bring its text back (0.18.2)', async () => {
  let release: (() => void) | undefined;
  const { core } = await start(fake({ translate: async (req) => (await new Promise<void>((r) => (release = r)), { text: `訳:${req.text}`, truncated: false }) }));
  try {
    const t = core.token;
    const running = call(core.port, 'POST', '/translate', t, { text: 'Text from before the clear.', session: 'chat-5' });
    for (let i = 0; i < 200 && !release; i++) await new Promise((r) => setTimeout(r, 5));
    await call(core.port, 'POST', '/cache/clear', t, {});
    release!();
    // The chat still gets its translation.
    assert.equal((await running).json.text, '訳:Text from before the clear.');
    assert.equal((await call(core.port, 'GET', '/recent', t)).json.records.length, 0);
    // The next reply is recorded as usual.
    release = undefined;
    const next = call(core.port, 'POST', '/translate', t, { text: 'Text after the clear.', session: 'chat-5' });
    for (let i = 0; i < 200 && !release; i++) await new Promise((r) => setTimeout(r, 5));
    release!();
    await next;
    assert.equal((await call(core.port, 'GET', '/recent', t)).json.records.length, 1);
  } finally {
    core.close('test');
  }
});

test('events: one report is stored as a whole, the summary has 30 days, and days older than a year leave (0.18.2)', () => {
  const store = new Store(':memory:');
  const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60_000);
  store.countEvents({ check_done: 1, finding_other: 2, check_clean: 0 });
  store.countEvent('block', 3, daysAgo(40));
  store.countEvent('block', 5, daysAgo(400));
  assert.deepEqual(store.eventSummary().last_30_days, { check_done: 1, finding_other: 2 });
  assert.deepEqual(store.eventSummary(daysAgo(399)).last_30_days.block, 8);
  store.trim(100);
  assert.deepEqual(store.eventSummary(daysAgo(399)).last_30_days.block, 3);
  // A report with a value that the table refuses changes nothing.
  assert.throws(() => store.countEvents({ check_done: 1, check_failed: 'x'.repeat(3) as unknown as number, block: { a: 1 } as unknown as number }));
  assert.deepEqual(store.eventSummary().today, { check_done: 1, finding_other: 2 });
  store.close();
});
