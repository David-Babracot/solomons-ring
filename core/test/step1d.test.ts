// Step 1d: cancellation, the remote flag, extraBody overrides, strict settings validation.

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isLoopback, type Backend, type PieceRequest, type Translation } from '../src/backends/backend.ts';
import { LlamaServerBackend } from '../src/backends/llama-server.ts';
import { OpenAICompatibleBackend, requestBody } from '../src/backends/openai-compatible.ts';
import { Store } from '../src/cache.ts';
import { loadConfig, type OpenAICompatibleSettings } from '../src/config.ts';
import { Engine } from '../src/translate.ts';

const config = loadConfig({ SOLOMONS_RING_DATA: mkdtempSync(join(tmpdir(), 'sr-base-')) });
const noGlossary = { ...config, commonGlossary: join(tmpdir(), 'missing-glossary.txt'), userGlossary: join(tmpdir(), 'missing-glossary.txt') };

/** A back end whose answers wait until the request's signal fires or `ms` pass. */
function slow(ms: number) {
  const seen: Array<{ text: string; aborted: () => boolean }> = [];
  const backend: Backend = {
    cacheId: 'slow|1',
    maxConcurrency: 1,
    remote: false,
    attempts: (f) => [f, undefined],
    warm() {},
    status: () => ({}),
    async stop() {},
    stopSync() {},
    translate(req: PieceRequest): Promise<Translation> {
      seen.push({ text: req.text, aborted: () => req.signal?.aborted === true });
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({ text: 'no japanese here', truncated: false }), ms);
        req.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(req.signal!.reason);
        });
      });
    },
  };
  return { backend, seen };
}

test('cancel: a running piece that nobody waits for stops, and its retry does not start', async () => {
  const { backend, seen } = slow(20_000);
  const logs: string[] = [];
  const e = new Engine(noGlossary, new Store(':memory:'), backend, (m) => logs.push(m));
  const t0 = Date.now();
  const r = await e.translate({ text: 'Hello there.', deadlineMs: 50 });
  assert.equal(r.status, 'unavailable');
  assert.ok(Date.now() - t0 < 5000);
  await new Promise((r) => setTimeout(r, 30));
  // One attempt only (the answer would fail the checks and cause a retry), and it was aborted.
  assert.equal(seen.length, 1);
  assert.equal(seen[0].aborted(), true);
  assert.ok(logs.includes('translation cancelled: nobody waits'), logs.join('\n'));
  assert.equal(e.queueLength, 0);
  // The same text again starts a new piece instead of joining the cancelled one.
  const again = e.translate({ text: 'Hello there.', deadlineMs: 50 });
  await again;
  assert.equal(seen.length, 2);
});

test('cancel: a prefetched piece is not cancelled when a waiter leaves', async () => {
  const { backend, seen } = slow(150);
  const e = new Engine(noGlossary, new Store(':memory:'), backend, () => {});
  e.prefetch({ text: 'Hello there.\n\n', session: 's' });
  await e.translate({ text: 'Hello there.', session: 's', deadlineMs: 20 });
  await new Promise((r) => setTimeout(r, 400));
  // It ran to the end, and its retry ran too (the fake answer fails the checks).
  assert.equal(seen.length, 2);
  assert.equal(seen[0].aborted(), false);
});

test('remote: loopback addresses stay on this PC', () => {
  assert.equal(isLoopback('http://127.0.0.1:11434/v1'), true);
  assert.equal(isLoopback('http://127.5.6.7:1/v1'), true);
  assert.equal(isLoopback('http://localhost:1234/v1'), true);
  assert.equal(isLoopback('http://[::1]:8080/v1'), true);
  assert.equal(isLoopback('http://192.168.1.5:11434/v1'), false);
  assert.equal(isLoopback('https://api.example.com/v1'), false);
  assert.equal(isLoopback('not a url'), false);
  const cfg = (baseUrl: string): OpenAICompatibleSettings => ({ type: 'openai-compatible', baseUrl, model: 'm', apiKeyEnv: 'X', maxConcurrency: 1, timeoutMs: 1000, extraBody: {} });
  assert.equal(new OpenAICompatibleBackend(cfg('https://api.example.com/v1'), {}, () => {}).remote, true);
  assert.equal(new OpenAICompatibleBackend(cfg('http://127.0.0.1:11434/v1'), {}, () => {}).status().remote, false);
  const llama = loadConfig({ SOLOMONS_RING_DATA: mkdtempSync(join(tmpdir(), 'sr-r-')), SOLOMONS_RING_PLAMO_URL: 'http://10.0.0.2:8095' });
  assert.equal(llama.backend.type, 'llama-server');
  if (llama.backend.type === 'llama-server') {
    assert.equal(new LlamaServerBackend(llama.backend, llama.dataDir, () => {}).remote, true);
    assert.equal(new LlamaServerBackend({ ...llama.backend, url: undefined }, llama.dataDir, () => {}).remote, false);
  }
});

test('extraBody: may change or remove temperature and max_tokens, never model, messages or stream', () => {
  const req: PieceRequest = { text: 'Hi.', from: 'en', to: 'ja', context: 'c', glossary: [], maxTokens: 77 };
  assert.deepEqual(Object.keys(requestBody({ model: 'm', extraBody: {} }, req)), ['temperature', 'max_tokens', 'model', 'messages', 'stream']);
  const b = requestBody({ model: 'm', extraBody: { temperature: 1, max_tokens: null, max_completion_tokens: 500, model: 'x', stream: true, messages: [] } }, req);
  assert.equal(b.temperature, 1);
  assert.equal('max_tokens' in b, false);
  assert.equal(b.max_completion_tokens, 500);
  assert.deepEqual([b.model, b.stream, (b.messages as unknown[]).length], ['m', false, 2]);
});

test('openai-compatible: a cancel is not an error of the server', async () => {
  const s = createServer((req) => {
    req.resume(); // never answers
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`;
  const b = new OpenAICompatibleBackend({ type: 'openai-compatible', baseUrl: url, model: 'm', apiKeyEnv: 'X', maxConcurrency: 1, timeoutMs: 5000, extraBody: {} }, {}, () => {});
  const ac = new AbortController();
  const p = b.translate({ text: 'Hi.', from: 'en', to: 'ja', context: 'c', glossary: [], maxTokens: 20, signal: ac.signal });
  setTimeout(() => ac.abort(new Error('nobody waits')), 30);
  await assert.rejects(p);
  assert.equal(b.status().state, 'unknown');
  assert.equal(b.status().last_error, null);
  s.closeAllConnections();
  await new Promise((r) => s.close(r));
});

test('settings: strict kinds, empty strings are "not set", environment values are checked too', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-cfg-'));
  writeFileSync(
    join(dir, 'a.json'),
    JSON.stringify({
      port: 99999,
      coreIdleMs: 0,
      maxPieceChars: 800,
      glossary: '',
      backend: { type: 'openai-compatible', baseUrl: 'http://user:pw@127.0.0.1:1/v1', model: 'm', maxConcurrency: 2.5, timeoutMs: 0, apiKeyEnv: '', extraBody: { model: 'x', top_k: 2 } },
    }),
  );
  const a = loadConfig({ SOLOMONS_RING_DATA: dir, SOLOMONS_RING_SETTINGS: join(dir, 'a.json'), SOLOMONS_RING_PORT: '  ' });
  assert.deepEqual([a.port, a.coreIdleMs, a.maxPieceChars], [8790, 3 * 60 * 60_000, 800]);
  assert.equal(a.backend.type, 'openai-compatible');
  if (a.backend.type === 'openai-compatible') {
    assert.deepEqual([a.backend.baseUrl, a.backend.maxConcurrency, a.backend.timeoutMs, a.backend.apiKeyEnv], ['', 1, 120_000, 'SOLOMONS_RING_API_KEY']);
  }
  assert.deepEqual(a.settingsProblems, [
    'port: expected a port number from 1 to 65535, ignored',
    'coreIdleMs: expected a time in milliseconds, a whole number from 1 to 2592000000, ignored',
    'backend.baseUrl: expected an http or https URL without a user name or password, ignored',
    'backend.maxConcurrency: expected a whole number from 1 to 100000, ignored',
    'backend.timeoutMs: expected a time in milliseconds, a whole number from 1 to 2592000000, ignored',
    'backend.extraBody.model: set by the core, ignored',
    'backend.baseUrl: required for openai-compatible',
  ]);
  writeFileSync(join(dir, 'b.json'), JSON.stringify({ backend: { port: 0, draftMax: 2.5, scanPorts: [], url: 'ftp://x' } }));
  const b = loadConfig({ SOLOMONS_RING_DATA: dir, SOLOMONS_RING_SETTINGS: join(dir, 'b.json'), SOLOMONS_RING_PORT: 'abc', SOLOMONS_RING_PLAMO_IDLE_MS: '-5' });
  assert.equal(b.port, 8790);
  assert.deepEqual(b.settingsProblems, [
    'backend.port: expected a port number from 1 to 65535, ignored',
    'backend.draftMax: expected a whole number from 1 to 100000, ignored',
    'backend.scanPorts: expected a list of port numbers, ignored',
    'backend.url: expected an http or https URL without a user name or password, ignored',
    'SOLOMONS_RING_PORT: expected a port number from 1 to 65535, ignored',
    'SOLOMONS_RING_PLAMO_IDLE_MS: expected a time in milliseconds, a whole number from 1 to 2592000000, ignored',
  ]);
});
