// Regression tests for the findings of the code review of 2026-12-06 (REVIEW-1c-codex.md,
// REVIEW-1c-agy.md) that were fixed right after step 1c.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Backend, PieceRequest, Translation } from '../src/backends/backend.ts';
import { chatCacheId, extractTranslation, OpenAICompatibleBackend } from '../src/backends/openai-compatible.ts';
import { Store } from '../src/cache.ts';
import { check, protect, unprotect } from '../src/checks.ts';
import { loadConfig, type OpenAICompatibleSettings } from '../src/config.ts';
import { translateDocument } from '../src/doc.ts';
import { ja } from '../src/languages/ja.ts';
import { Engine } from '../src/translate.ts';

const config = loadConfig({ SOLOMONS_RING_DATA: mkdtempSync(join(tmpdir(), 'sr-base-')) });
const noGlossary = { ...config, commonGlossary: join(tmpdir(), 'missing-glossary.txt'), userGlossary: join(tmpdir(), 'missing-glossary.txt') };

test('doc: a chunk that failed is translated again on the next run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-doc-'));
  const src = join(dir, 'a.md');
  writeFileSync(src, 'One.\n\nTwo.\n\nThree.\n');
  let down = true;
  const calls: string[] = [];
  const translate = async (text: string) => {
    calls.push(text);
    if (text === 'One.') return { text: '一。', status: 'ok' };
    if (text === 'Three.') return { text: `${ja.untranslatedMark}Three.`, status: 'partial' };
    return down ? { text, status: 'unavailable' } : { text: '二。', status: 'ok' };
  };
  const r1 = await translateDocument(src, translate, ja);
  assert.equal(r1.status, 'partial');
  const first = readFileSync(join(dir, 'a.ja.md'), 'utf8').split('\n')[0];
  assert.match(first, /chunks: [0-9a-f]{12},![0-9a-f]{12},![0-9a-f]{12} -->$/);

  // The core is back. "Two." is translated again; "Three." was corrected by hand and is kept.
  down = false;
  const out = join(dir, 'a.ja.md');
  writeFileSync(out, readFileSync(out, 'utf8').replace(`${ja.untranslatedMark}Three.`, '三（手直し）。'));
  calls.length = 0;
  const r2 = await translateDocument(src, translate, ja);
  assert.deepEqual(calls, ['Two.']);
  assert.deepEqual([r2.translated, r2.reused, r2.status], [1, 2, 'ok']);
  const text = readFileSync(out, 'utf8');
  assert.match(text.split('\n')[0], /chunks: [0-9a-f]{12},[0-9a-f]{12},[0-9a-f]{12} -->$/);
  assert.ok(text.includes('二。') && text.includes('三（手直し）。'), text);
});

test('log: a failed check logs the kinds of failure, not the text', async () => {
  const logs: string[] = [];
  const backend: Backend = {
    cacheId: 'fake|1',
    maxConcurrency: 1,
    remote: false,
    attempts: (f) => [f, undefined],
    warm() {},
    status: () => ({}),
    async stop() {},
    stopSync() {},
    translate: async (): Promise<Translation> => ({ text: '秘密は消えました。', truncated: false }),
  };
  const e = new Engine(noGlossary, new Store(':memory:'), backend, (m) => logs.push(m));
  const r = await e.translate({ text: 'Use `SECRET_TOKEN=abc123` with 作業中 here.' });
  assert.equal(r.failed, 1);
  const line = logs.find((l) => l.startsWith('check failed'));
  assert.equal(line, 'check failed: code span lost; Japanese span lost');
  assert.ok(!logs.some((l) => l.includes('SECRET') || l.includes('作業中')), logs.join('\n'));
});

test('engine: a chat prefetch lifts a queued document piece out of the background', async () => {
  const calls: string[] = [];
  const backend: Backend = {
    cacheId: 'fake|2',
    maxConcurrency: 1,
    remote: false,
    attempts: (f) => [f],
    warm() {},
    status: () => ({}),
    async stop() {},
    stopSync() {},
    async translate(req: PieceRequest): Promise<Translation> {
      calls.push(req.text);
      await new Promise((r) => setTimeout(r, 30));
      return { text: `訳:${req.text}`, truncated: false };
    },
  };
  const e = new Engine(noGlossary, new Store(':memory:'), backend, () => {});
  // Background work with the chat context (so that its pieces have the same keys as a chat's):
  // B1 runs; B2 and B3 wait in the background. A chat prefetches B3 (here the first text of its
  // reply, as in the second request): the shared job leaves the background and goes before B2.
  const bg = Promise.all([e.translate({ text: 'B1.\n\nB2.', session: 'bg', background: true }), e.translate({ text: 'B3.', session: 'bg0', background: true })]);
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(e.prefetch({ text: 'B3.\n\n', session: 'chat' }), { queued: 0, known: 1 });
  await bg;
  assert.deepEqual(calls, ['B1.', 'B3.', 'B2.']);
});

test('checks: a term that is also a code span keeps its code span', () => {
  const src = 'The menu 「設定」 maps to `「設定」` in the file.';
  const p = protect(src, ja);
  assert.deepEqual(p.spans, []);
  assert.equal(p.text, src);
  const out = unprotect('メニューの「設定」はファイルの`「設定」`に対応します。', p.spans);
  assert.deepEqual(check(src, out, [], false, ja).hard, []);
});

test('openai-compatible: quotes, empty reasoning, JSON errors, error text', async () => {
  assert.equal(extractTranslation('"A" または "B"', 'A or B'), '"A" または "B"');
  assert.equal(extractTranslation('"こんにちは。"', 'Hello.'), 'こんにちは。');

  const answers: Array<{ status: number; body: string }> = [
    { status: 200, body: JSON.stringify({ choices: [{ message: { content: '', reasoning: '' }, finish_reason: 'stop' }] }) },
    { status: 200, body: '<html>proxy error</html>' },
    { status: 500, body: JSON.stringify({ error: { message: 'failed on: Run the secret plan' } }) },
  ];
  const s = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const a = answers.shift()!;
      res.writeHead(a.status, { 'Content-Type': 'application/json' });
      res.end(a.body);
    });
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`;
  const logs: string[] = [];
  const cfg: OpenAICompatibleSettings = { type: 'openai-compatible', baseUrl: url, model: 'm', apiKeyEnv: 'X', maxConcurrency: 1, timeoutMs: 5000, extraBody: {} };
  const b = new OpenAICompatibleBackend(cfg, {}, (m) => logs.push(m));
  const req: PieceRequest = { text: 'Hi.', from: 'en', to: 'ja', context: 'c', glossary: [], maxTokens: 20 };
  try {
    // An empty reasoning field is not a stop at the limit.
    assert.deepEqual(await b.translate(req).then((t) => [t.text, t.truncated]), ['', false]);
    await assert.rejects(b.translate(req), /not JSON/);
    assert.equal(b.status().state, 'error');
    await assert.rejects(b.translate(req), /answered 500$/);
    assert.ok(!logs.some((l) => l.includes('secret')), logs.join('\n'));
  } finally {
    await new Promise((r) => s.close(r));
  }
});

test('cache id: server, model and extra request fields are part of it, the key order is not', () => {
  const base = { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:9b', extraBody: { reasoning_effort: 'none', top_k: 1 } };
  const id = chatCacheId(base);
  assert.equal(chatCacheId({ ...base, extraBody: { top_k: 1, reasoning_effort: 'none' } }), id);
  assert.notEqual(chatCacheId({ ...base, baseUrl: 'http://127.0.0.1:1234/v1' }), id);
  assert.notEqual(chatCacheId({ ...base, model: 'gemma4:e4b' }), id);
  assert.notEqual(chatCacheId({ ...base, extraBody: { reasoning_effort: 'low', top_k: 1 } }), id);
  assert.match(chatCacheId({ ...base, extraBody: {} }), /\|-\|chat-prompt-/);
});
