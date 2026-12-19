import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Backend, PieceRequest, Translation } from '../src/backends/backend.ts';
import { createBackend } from '../src/backends/index.ts';
import { buildMessages, CHAT_PROMPT_VERSION, extractTranslation, OpenAICompatibleBackend } from '../src/backends/openai-compatible.ts';
import { Store } from '../src/cache.ts';
import { loadConfig, type OpenAICompatibleSettings } from '../src/config.ts';
import { Engine } from '../src/translate.ts';

/** Base settings from an empty data folder: the tests never read the user's settings.json. */
const config = loadConfig({ SOLOMONS_RING_DATA: mkdtempSync(join(tmpdir(), 'sr-base-')) });

const REQ: PieceRequest = {
  text: 'Run `npm test` in the session.',
  from: 'en',
  to: 'ja',
  context: 'A chat reply.',
  glossary: [{ en: 'session', target: 'セッション' }],
  form: 'polite',
  maxTokens: 100,
};

function settings(over: Partial<OpenAICompatibleSettings> = {}): OpenAICompatibleSettings {
  return { type: 'openai-compatible', baseUrl: '', model: 'm1', apiKeyEnv: 'SR_TEST_KEY', maxConcurrency: 1, timeoutMs: 5000, extraBody: {}, ...over };
}

/** A local server with the OpenAI chat API. `answer` builds the response for each request body. */
async function server(answer: (body: any, req: IncomingMessage) => { status?: number; json: unknown }) {
  const seen: Array<{ body: any; auth: string | undefined }> = [];
  const s = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seen.push({ body, auth: req.headers.authorization });
    const a = answer(body, req);
    res.writeHead(a.status ?? 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(a.json));
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/v1`, seen, close: () => new Promise((r) => s.close(r)) };
}

const reply = (content: string | null, finish = 'stop') => ({ json: { choices: [{ message: { role: 'assistant', content }, finish_reason: finish }], usage: { prompt_tokens: 90, completion_tokens: 7 } } });

test('config: openai-compatible settings, defaults and required keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-cfg-'));
  writeFileSync(join(dir, 'a.json'), JSON.stringify({ backend: { type: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1/', model: 'gemma4:e4b', maxConcurrency: 2, extraBody: { reasoning_effort: 'none' }, draftMax: 3 } }));
  const a = loadConfig({ SOLOMONS_RING_DATA: dir, SOLOMONS_RING_SETTINGS: join(dir, 'a.json'), SOLOMONS_RING_PLAMO_URL: 'http://x' });
  assert.deepEqual(a.backend, {
    type: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'gemma4:e4b',
    apiKeyEnv: 'SOLOMONS_RING_API_KEY',
    maxConcurrency: 2,
    timeoutMs: 120_000,
    extraBody: { reasoning_effort: 'none' },
  });
  assert.deepEqual(a.settingsProblems, ['backend.draftMax: unknown setting, ignored']);
  writeFileSync(join(dir, 'b.json'), JSON.stringify({ backend: { type: 'openai-compatible', extraBody: 'x' } }));
  assert.deepEqual(loadConfig({ SOLOMONS_RING_DATA: dir, SOLOMONS_RING_SETTINGS: join(dir, 'b.json') }).settingsProblems, [
    'backend.extraBody: expected an object, ignored',
    'backend.baseUrl: required for openai-compatible',
    'backend.model: required for openai-compatible',
  ]);
});

test('config: the openai-compatible example settings file has no problems', () => {
  const example = join(import.meta.dirname, '..', 'settings.openai-compatible.example.json');
  const cfg = loadConfig({ SOLOMONS_RING_DATA: mkdtempSync(join(tmpdir(), 'sr-cfg-')), SOLOMONS_RING_SETTINGS: example });
  assert.deepEqual(cfg.settingsProblems, []);
  assert.equal(cfg.backend.type, 'openai-compatible');
});

test('openai-compatible: the chat prompt', () => {
  const [system, user] = buildMessages(REQ);
  assert.equal(user.content, REQ.text);
  assert.match(system.content, /^You translate text from English into Japanese\./);
  assert.ok(system.content.includes('A chat reply.'));
  assert.ok(system.content.includes('"session" → "セッション"'));
  assert.ok(system.content.includes('polite style'));
  assert.ok(!buildMessages({ ...REQ, form: undefined, glossary: [] })[0].content.match(/style|Use these translations/));
  assert.ok(buildMessages({ ...REQ, form: 'plain' })[0].content.includes('heading or a label'));
});

test('openai-compatible: extraction of the translation', () => {
  assert.equal(extractTranslation('  <think>Let me see.</think>\n\n`npm test` を実行します。 ', 'Run `npm test`.'), '`npm test` を実行します。');
  assert.equal(extractTranslation('<think>Still thinking and', 'x'), '');
  assert.equal(extractTranslation('Translation: こんにちは。', 'Hello.'), 'こんにちは。');
  assert.equal(extractTranslation('翻訳：こんにちは。', 'Hello.'), 'こんにちは。');
  assert.equal(extractTranslation('```\nこんにちは。\n```', 'Hello.'), 'こんにちは。');
  assert.equal(extractTranslation('```ts\nconst a = 1;\n```', '```ts\nconst a = 1;\n```'), '```ts\nconst a = 1;\n```');
  assert.equal(extractTranslation('"こんにちは。"', 'Hello.'), 'こんにちは。');
  assert.equal(extractTranslation('"引用"', '"Quote"'), '"引用"');
  // Backticks that the model added around plain words go; spans of the source stay.
  assert.equal(extractTranslation('**`次へ`。** `npm test` を`API`で実行します。', '**Next.** Run `npm test` with the API.'), '**次へ。** `npm test` をAPIで実行します。');
  assert.equal(extractTranslation('`作業中` を使います。', 'Use `作業中`.'), '`作業中` を使います。');
  assert.equal(extractTranslation('``a`b`` です', 'is ``a`b``'), '``a`b`` です');
});

test('openai-compatible: request, key from the environment, extra body, result', async () => {
  const s = await server(() => reply('`npm test` をセッションで実行します。'));
  try {
    const b = new OpenAICompatibleBackend(settings({ baseUrl: s.url, extraBody: { reasoning_effort: 'none', temperature: 0.9 } }), { SR_TEST_KEY: 'k-123' }, () => {});
    const t = await b.translate(REQ);
    assert.deepEqual([t.text, t.truncated, t.inTokens, t.outTokens], ['`npm test` をセッションで実行します。', false, 90, 7]);
    const { body, auth } = s.seen[0];
    assert.equal(auth, 'Bearer k-123');
    // extraBody may change temperature (step 1d); model, messages and stream come from the core.
    assert.deepEqual([body.model, body.temperature, body.max_tokens, body.stream, body.reasoning_effort], ['m1', 0.9, 100, false, 'none']);
    assert.deepEqual(body.messages, buildMessages(REQ));
    assert.match(b.cacheId, new RegExp(`^openai-compatible\\|${s.url.toLowerCase().replace(/[.]/g, '\\.')}\\|m1\\|[0-9a-f]{12}\\|chat-prompt-${CHAT_PROMPT_VERSION}$`));
    assert.deepEqual(b.attempts('plain'), ['plain', undefined]);
    assert.equal(b.status().api_key, 'set');
    assert.equal(b.status().state, 'ok');
    // Without the key in the environment, no Authorization header.
    await new OpenAICompatibleBackend(settings({ baseUrl: s.url }), {}, () => {}).translate(REQ);
    assert.equal(s.seen[1].auth, undefined);
  } finally {
    await s.close();
  }
});

test('openai-compatible: stop at the limit, reasoning without an answer, server errors', async () => {
  const answers = [
    reply('途中で', 'length'),
    reply('<think>long reasoning', 'stop'),
    reply(null),
    { json: { choices: [{ message: { role: 'assistant', content: '', reasoning: 'Thinking Process: ...' }, finish_reason: 'length' }] } },
    { status: 404, json: { error: { message: 'model "m1" not found' } } }];
  const s = await server(() => answers.shift()!);
  const logs: string[] = [];
  try {
    const b = new OpenAICompatibleBackend(settings({ baseUrl: s.url }), {}, (m) => logs.push(m));
    assert.deepEqual(await b.translate(REQ).then((t) => [t.text, t.truncated]), ['途中で', true]);
    assert.deepEqual(await b.translate(REQ).then((t) => [t.text, t.truncated]), ['', true]);
    assert.deepEqual(await b.translate(REQ).then((t) => [t.text, t.truncated]), ['', false]);
    assert.equal(b.status().hint, null);
    // A thinking model that used all tokens in its reasoning field: a hint for the settings.
    assert.deepEqual(await b.translate(REQ).then((t) => [t.text, t.truncated]), ['', true]);
    assert.match(String(b.status().hint), /extraBody/);
    // The server's own message is never kept (it may repeat parts of the key): only a hint.
    await assert.rejects(b.translate(REQ), /answered 404 \(the base URL or the model name is wrong\)$/);
    assert.doesNotMatch(String(b.status().last_error), /m1/);
    assert.equal(b.status().state, 'error');
    assert.equal(logs.length, 2);
  } finally {
    await s.close();
  }
  const down = new OpenAICompatibleBackend(settings({ baseUrl: s.url }), {}, () => {});
  await assert.rejects(down.translate(REQ), /cannot reach/);
  await assert.rejects(new OpenAICompatibleBackend(settings(), {}, () => {}).translate(REQ), /must be set/);
});

test('openai-compatible: an empty answer stays English in the engine', async () => {
  const s = await server(() => reply(''));
  try {
    const cfg = { ...config, commonGlossary: join(tmpdir(), 'missing-glossary.txt'), userGlossary: join(tmpdir(), 'missing-glossary.txt'), backend: settings({ baseUrl: s.url }) };
    const e = new Engine(cfg, new Store(':memory:'), createBackend(cfg, {}, () => {}), () => {});
    const r = await e.translate({ text: 'Hello.' });
    assert.equal(r.status, 'unavailable');
    assert.equal(r.failed, 1);
    assert.equal(s.seen.length, 2);
  } finally {
    await s.close();
  }
});

test('engine: maxConcurrency pieces run at the same time', async () => {
  let now = 0;
  let most = 0;
  const backend: Backend = {
    cacheId: 'fake|c|1',
    maxConcurrency: 2,
    remote: false,
    attempts: (f) => [f],
    warm() {},
    status: () => ({}),
    async stop() {},
    stopSync() {},
    async translate(req): Promise<Translation> {
      now++;
      most = Math.max(most, now);
      await new Promise((r) => setTimeout(r, 30));
      now--;
      return { text: `訳:${req.text}`, truncated: false };
    },
  };
  const e = new Engine({ ...config, commonGlossary: join(tmpdir(), 'missing-glossary.txt'), userGlossary: join(tmpdir(), 'missing-glossary.txt') }, new Store(':memory:'), backend, () => {});
  const t0 = Date.now();
  const r = await e.translate({ text: 'A.\n\nB.\n\nC.\n\nD.' });
  assert.equal(r.status, 'ok');
  assert.equal(most, 2);
  assert.ok(Date.now() - t0 < 110, `took ${Date.now() - t0} ms`);
  assert.equal(e.queueLength, 0);
});
