// The translation models of the PLaMo API: the request, the settings, and the wait after a 429.

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PieceRequest } from '../src/backends/backend.ts';
import { chatCacheId, OpenAICompatibleBackend, requestBody, retryAfterMs } from '../src/backends/openai-compatible.ts';
import { isPlamoTranslate, plamoLanguage } from '../src/backends/plamo-api.ts';
import { dataDirOf, loadConfig, type OpenAICompatibleSettings } from '../src/config.ts';

const REQ: PieceRequest = { text: 'Open the session.', from: 'en', to: 'ja', context: 'A chat reply.', glossary: [{ en: 'session', target: 'セッション' }], form: 'polite', maxTokens: 100 };
const MODEL = 'plamo-3.0-translate-trial';

test('plamo api: only the names of the API; the language codes', () => {
  assert.deepEqual([MODEL, 'plamo-3.0-translate', 'PLaMo-3.1-translate'].map(isPlamoTranslate), [true, true, true]);
  assert.deepEqual(['plamo-3.1-prime', 'plamo-3-translate-31b-Q4_K_M', 'pfnet/plamo-3-translate', 'plamo-3.0-translated'].map(isPlamoTranslate), [false, false, false, false]);
  assert.deepEqual(['ja', 'pt-BR', 'zh', 'zh-TW', 'zh-hant', 'zh-hans'].map(plamoLanguage), ['ja', 'pt', 'zh-hans', 'zh-hant', 'zh-hant', 'zh-hans']);
});

test('plamo api: the text alone as the user message, everything else in chat_template_kwargs', () => {
  const cfg = { model: MODEL, extraBody: { chat_template_kwargs: { target_lang: 'xx' } } };
  assert.deepEqual(requestBody(cfg, REQ), {
    temperature: 0,
    max_tokens: 100,
    model: MODEL,
    stream: false,
    messages: [{ role: 'user', content: 'Open the session.' }],
    chat_template_kwargs: { source_lang: 'en', target_lang: 'ja', context: 'A chat reply.', glossary: [{ source: 'session', target: 'セッション' }], form: 'polite' },
  });
  // No form outside Japanese, no empty glossary, no control tokens of the model.
  const de = requestBody({ model: MODEL, extraBody: {} }, { ...REQ, to: 'de', glossary: [{ en: 'x', target: ' ' }], text: 'a <|plamo:tag|> b' }) as any;
  assert.deepEqual(de.chat_template_kwargs, { source_lang: 'en', target_lang: 'de', context: 'A chat reply.' });
  assert.equal(de.messages[0].content, 'a <|plamo :tag|> b');
  // The other models keep the chat prompt, and no cached translation is shared.
  assert.equal((requestBody({ model: 'plamo-3.1-prime', extraBody: {} }, REQ) as any).messages[0].role, 'system');
  assert.match(chatCacheId({ baseUrl: 'https://x/v1', model: MODEL, extraBody: {} }), /\|plamo-api-1$/);
});

test('plamo api: the example settings; several pieces at once unless the settings say otherwise', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-plamo-'));
  const load = (text?: string) => loadConfig({ SOLOMONS_RING_DATA: dir, SOLOMONS_RING_SETTINGS: join(import.meta.dirname, '..', 'settings.plamo-api.example.json') }, text);
  assert.deepEqual(load().settingsProblems, []);
  const concurrency = (over: object) => (load(JSON.stringify({ backend: { type: 'openai-compatible', baseUrl: 'https://x/v1', model: MODEL, ...over } })).backend as OpenAICompatibleSettings).maxConcurrency;
  assert.deepEqual([concurrency({}), concurrency({ maxConcurrency: 1 }), concurrency({ model: 'other' })], [4, 1, 1]);
});

/** A server that refuses the first `refuse` requests with a 429. */
async function limited(refuse: number, retryAfter?: string) {
  const times: number[] = [];
  const s = createServer((req, res) => {
    req.resume();
    times.push(Date.now());
    if (times.length <= refuse) return void res.writeHead(429, retryAfter ? { 'Retry-After': retryAfter } : {}).end('{}');
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: '「開きます」' }, finish_reason: 'stop' }] }));
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const baseUrl = `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`;
  const backend = new OpenAICompatibleBackend({ type: 'openai-compatible', baseUrl, model: MODEL, apiKeyEnv: 'K', maxConcurrency: 4, timeoutMs: 5000, extraBody: {} }, {}, () => {});
  return { backend, times, close: () => new Promise((r) => (s.closeAllConnections(), s.close(r))) };
}

test('request limit: a 429 with Retry-After waits and tries again; other pieces wait too', async () => {
  const s = await limited(1, '1');
  const first = s.backend.translate(REQ);
  await new Promise((r) => setTimeout(r, 200));
  const second = s.backend.translate(REQ);
  assert.equal((await first).text, '「開きます」');
  await second;
  assert.equal(s.times.length, 3);
  assert.ok(s.times[1] - s.times[0] >= 990 && s.times[2] - s.times[0] >= 990, String(s.times.map((t) => t - s.times[0])));
  assert.equal(s.backend.status().last_error, null);
  await s.close();
});

test('request limit: a cancel ends the wait; no header or a long wait is an error', async () => {
  const s = await limited(9, '30');
  const c = new AbortController();
  const p = s.backend.translate({ ...REQ, signal: c.signal });
  setTimeout(() => c.abort(new Error('nobody waits')), 200);
  const t0 = Date.now();
  await assert.rejects(p);
  assert.ok(Date.now() - t0 < 2000);
  await s.close();
  for (const header of [undefined, '86400']) {
    const e = await limited(9, header);
    await assert.rejects(e.backend.translate(REQ), /answered 429/);
    assert.equal(e.times.length, 1);
    await e.close();
  }
  assert.deepEqual([retryAfterMs('2'), retryAfterMs(null), retryAfterMs('soon'), retryAfterMs(new Date(5000).toUTCString(), 2000)], [2000, undefined, undefined, 3000]);
});

test('data folder: the usual place of each system', () => {
  assert.equal(dataDirOf({ HOME: '/home/u' }, 'darwin').replaceAll('\\', '/'), '/home/u/.local/share/solomons-ring');
  assert.match(dataDirOf({ LOCALAPPDATA: 'L' }, 'win32'), /^L[\\/]solomons-ring$/);
  assert.equal(dataDirOf({ SOLOMONS_RING_DATA: 'D', HOME: '/h' }, 'darwin'), 'D');
});
