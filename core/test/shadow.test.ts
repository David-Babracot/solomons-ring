// Core 0.17.0: the text before a piece as context, and the parallel test of a second model.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startCore } from '../src/app.ts';
import type { Backend, PieceRequest, Translation } from '../src/backends/backend.ts';
import { Store } from '../src/cache.ts';
import { loadConfig } from '../src/config.ts';
import { ja } from '../src/languages/ja.ts';
import { parse, slotsWithBefore, tail } from '../src/markdown.ts';
import { parseShadowSettings } from '../src/shadow.ts';
import { contextWith, Engine } from '../src/translate.ts';

function recorder(answer: (req: PieceRequest, n: number) => string = (r) => `訳:${r.text}`) {
  const requests: PieceRequest[] = [];
  const backend: Backend = {
    cacheId: 'fake|shadow', maxConcurrency: 1, remote: false, attempts: (f) => [f, undefined], warm() {}, status: () => ({}), async stop() {}, stopSync() {},
    translate: async (req): Promise<Translation> => ({ text: answer(req, requests.push(req)), truncated: false }),
  };
  return { requests, backend };
}
const cfgFor = (dataDir: string) => ({ ...loadConfig({ SOLOMONS_RING_DATA: dataDir }), port: 0, commonGlossary: '', userGlossary: '' });
const befores = (text: string) => slotsWithBefore(parse(text, ja.labelPunct), (s) => ja.isMostlyTarget(s)).map((x) => [x.slot.src, x.before]);

test('the text before: paragraphs, lists, bold titles, tables, code and Japanese text', () => {
  assert.deepEqual(befores('# Title\n\nFirst one.\n\n```\ncode\n```\n- **Point.** Body here.\n- Next item.'), [
    ['Title', ''], ['First one.', 'Title'], ['Point', 'First one.'], ['Body here.', 'Point'], ['Next item.', 'Body here.'],
  ]);
  // Every cell gets the text before the table, also in later rows; the text after it does not get a cell.
  assert.deepEqual(befores('The prices:\n\n| Vendor | Price |\n|---|---|\n| One | Quote needed |\n\nDone.'), [
    ['The prices:', ''], ['Vendor', 'The prices:'], ['Price', 'The prices:'], ['One', 'The prices:'], ['Quote needed', 'The prices:'], ['Done.', 'The prices:'],
  ]);
  // Text that is already Japanese is no context.
  assert.deepEqual(befores('First one.\n\nこれは日本語の文です。\n\nLast one.').at(-1), ['Last one.', 'First one.']);
});

test('the text before: at most 300 characters, cut at a sentence', () => {
  assert.equal(tail('Short.'), 'Short.');
  const long = `${'Old words here. '.repeat(30)}The last sentence.`;
  const t = tail(long);
  assert.ok(t.length <= 300 && t.startsWith('Old words') && t.endsWith('The last sentence.'), t);
  assert.ok(tail('word '.repeat(200)).startsWith('word'));
  assert.equal(tail('x'.repeat(400)).length, 300);
});

test('engine: the text before reaches the translator, the early and the final request share the pieces', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-shadow-'));
  const { requests, backend } = recorder();
  const store = new Store(':memory:');
  const e = new Engine(cfgFor(dir), store, backend, () => {});
  const text = 'The order of the columns changed.\n\nThe order is fixed now.\n\n';
  e.prefetch({ text });
  await new Promise((r) => setTimeout(r, 50));
  const r = await e.translate({ text: `${text}Done.` });
  assert.deepEqual([r.status, r.cached, r.translated], ['ok', 2, 1]);
  assert.deepEqual(requests.map((q) => q.context), [
    ja.chatContext,
    contextWith(ja.chatContext, 'The order of the columns changed.'),
    contextWith(ja.chatContext, 'The order is fixed now.'),
  ]);
  // The same sentence after another text is another translation.
  assert.equal((await e.translate({ text: 'A customer called.\n\nThe order is fixed now.' })).cached, 0);
});

test('engine: the second try leaves out the text before', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-shadow-'));
  const { requests, backend } = recorder((r) => (r.context.includes('for reference only') ? '' : '訳です。'));
  const e = new Engine(cfgFor(dir), new Store(':memory:'), backend, () => {});
  const r = await e.translate({ text: 'First one.\n\nSecond one.' });
  assert.equal(r.text, '訳です。\n\n訳です。');
  assert.deepEqual(requests.map((q) => [q.text, q.context.includes('for reference only')]), [['First one.', false], ['Second one.', true], ['Second one.', false]]);
});

test('shadow settings: types and defaults', () => {
  assert.equal(parseShadowSettings('{'), 'the file is not valid JSON');
  assert.equal(parseShadowSettings('[]'), 'the file is not a JSON object');
  assert.equal(parseShadowSettings('{"enabled": 1}'), 'a value has the wrong type');
  assert.equal(parseShadowSettings('{"threads": 0}'), 'threads must be a whole number above 0');
  const s = parseShadowSettings('{"enabled": true, "model": "m"}');
  assert.ok(typeof s !== 'string' && s.enabled && s.port === 8190 && s.threads === 8);
});

/** A core with a fake second model that listens only after its start. */
async function world(over: { free?: () => number; reply?: (prompt: string) => string | undefined; enabled?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sr-shadow-'));
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  const w = { dir, prompts: [] as string[], starts: [] as string[][], kills: 0, server: undefined as Server | undefined };
  const model = join(dir, 'small.gguf');
  writeFileSync(model, '');
  const file = join(dir, 'shadow.local.json');
  const write = (o: object) => writeFileSync(file, JSON.stringify({ enabled: true, server: model, model, port, idleMs: 200_000, ...o }));
  if (over.enabled !== false) write({});
  const close = () => {
    w.server?.closeAllConnections();
    w.server?.close();
    w.server = undefined;
  };
  const { backend, requests } = recorder();
  const core = await startCore(cfgFor(dir), {
    log: () => {}, backend, onExit: () => {}, shadowFile: file,
    shadowDeps: {
      pace: 0.002,
      freeMiB: over.free ?? (() => 50_000),
      launch: (_server, args) => {
        w.starts.push(args);
        w.server = createServer(async (req, res) => {
          let body = '';
          for await (const c of req) body += c;
          const send = (o: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
          if (req.url === '/health') return send({ status: 'ok' });
          if (req.url === '/props') return send({ model_path: model });
          const prompt = JSON.parse(body).prompt as string;
          w.prompts.push(prompt);
          const content = (over.reply ?? (() => '小さいモデルの訳です。'))(prompt);
          if (content === undefined) return res.writeHead(500).end();
          send({ content, stop_type: 'eos' });
        }).listen(port, '127.0.0.1');
        return { pid: 999_999, exited: () => false };
      },
      kill: () => {
        w.kills++;
        close();
      },
    },
  });
  const health = async () =>
    ((await (await fetch(`http://127.0.0.1:${core.port}/health`, { headers: { Authorization: `Bearer ${core.token}` } })).json()) as any).shadow;
  const until = async (ok: (h: any) => boolean) => {
    for (let i = 0; i < 300; i++) {
      const h = await health();
      if (ok(h)) return h;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timeout: ${JSON.stringify(await health())}`);
  };
  return { ...w, w, core, write, health, until, requests, end: () => (core.close('test'), close()) };
}

test('shadow: the second model translates the same pieces with the same context, the user sees the first', async () => {
  const x = await world();
  try {
    const r = await x.core.engine.translate({ text: 'First one.\n\nSecond one.' });
    assert.equal(r.text, '訳:First one.\n\n訳:Second one.');
    const h = await x.until((s) => s.done === 2);
    assert.deepEqual([h.enabled, h.pending, h.identical, h.failed_checks, h.last_error], [true, 0, 0, 0, null]);
    assert.equal(JSON.stringify(h).includes('小さい'), false);
    assert.equal(x.w.starts.length, 1);
    const args = x.w.starts[0];
    assert.equal(args[args.indexOf('--device') + 1], 'none');
    assert.deepEqual(x.w.prompts.map((p) => p.includes('for reference only: "First one."')), [false, true]);
    // A stored translation is not translated again.
    await x.core.engine.translate({ text: 'First one.' });
    assert.equal((await x.health()).pending, 0);
    // Clearing the translations clears both.
    x.core.store.clear();
    assert.equal((await x.health()).done, 0);
  } finally {
    x.end();
  }
  assert.equal(x.w.kills, 1);
  assert.equal(existsSync(join(x.dir, 'shadow.pid')), false);
});

test('shadow: off without the file or when it says so, and switched without a restart', async () => {
  const x = await world({ enabled: false });
  try {
    await x.core.engine.translate({ text: 'Too early.' });
    assert.deepEqual([(await x.health()).enabled, (await x.health()).pending], [false, 0]);
    x.write({});
    await x.core.engine.translate({ text: 'Now it counts.' });
    await x.until((s) => s.done === 1);
    x.write({ enabled: false, threads: 4 });
    await x.until((s) => s.state === 'off');
    assert.equal(x.w.kills, 1);
    await x.core.engine.translate({ text: 'Too late.' });
    assert.equal((await x.health()).pending, 0);
  } finally {
    x.end();
  }
});

test('shadow: low memory stops the server, and the work continues later', async () => {
  let free = 1000;
  const x = await world({ free: () => free });
  try {
    await x.core.engine.translate({ text: 'First one.' });
    await x.until((s) => s.state === 'low-memory');
    assert.deepEqual([x.w.starts.length, (await x.health()).pending], [0, 1]);
    free = 50_000;
    await x.until((s) => s.done === 1);
    free = 1000;
    await x.core.engine.translate({ text: 'Second one.' });
    await x.until((s) => s.state === 'low-memory');
    assert.equal(x.w.kills, 1);
  } finally {
    x.end();
  }
});

test('shadow: an error of the second model never reaches the chat, and a piece without an answer is given up', async () => {
  const x = await world({ reply: (p) => (p.includes('Bad one.') ? undefined : '訳です。') });
  try {
    const r = await x.core.engine.translate({ text: 'Bad one.' });
    assert.deepEqual([r.status, r.text], ['ok', '訳:Bad one.']);
    const h = await x.until((s) => s.done === 1);
    assert.equal(h.failed_checks, 1);
    assert.equal(x.w.prompts.length, 3);
    await x.core.engine.translate({ text: 'Good one.' });
    assert.equal((await x.until((s) => s.done === 2)).failed_checks, 1);
  } finally {
    x.end();
  }
});

test('shadow: a port of the translator in use is refused', async () => {
  const x = await world();
  try {
    x.write({ port: 8095 });
    const h = await x.until((s) => s.last_error !== null);
    assert.match(h.last_error, /port 8095 belongs to the translator in use/);
    assert.equal(h.enabled, false);
  } finally {
    x.end();
  }
});

test('shadow: the queue survives a restart, and trimming removes what has no translation any more', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-shadow-'));
  const meta = { form: 'polite', kind: 'chat' as const, entries: [], before: 'Before.' };
  let s = new Store(dir);
  for (const k of ['a', 'b', 'c']) {
    s.put(k, '訳', [], k.toUpperCase(), meta);
    s.shadowAdd(k, 'ctx', 2);
  }
  s.close();
  s = new Store(dir);
  assert.deepEqual(s.shadowNext(), { key: 'a', context: 'ctx', src: 'A', meta });
  s.shadowDone('a', { out: '訳', hard: [], soft: [], ms: 10.4 });
  // 'c' came when two already waited.
  assert.deepEqual(s.shadowSummary(), { pending: 1, done: 1, identical: 1, failed_checks: 0, average_ms: 10 });
  s.trim(0);
  assert.deepEqual(s.shadowSummary(), { pending: 0, done: 0, identical: 0, failed_checks: 0, average_ms: null });
  s.close();
  assert.ok(readFileSync(join(dir, 'core.sqlite')).length > 0);
});
