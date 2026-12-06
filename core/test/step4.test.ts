// Step 4: the relay's reports (`POST /relay/report`), kept in `relay.json` and shown in /health.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startCore } from '../src/app.ts';
import type { Backend, PieceRequest, Translation } from '../src/backends/backend.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { RELAY_STATE_FILE, RelayStateStore } from '../src/relay-state.ts';

const fake: Backend = {
  cacheId: 'fake|step4',
  maxConcurrency: 1,
  remote: false,
  attempts: (f) => [f],
  warm() {},
  status: () => ({ type: 'fake' }),
  async stop() {},
  stopSync() {},
  translate: async (req: PieceRequest): Promise<Translation> => ({ text: `訳:${req.text}`, truncated: false }),
};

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

test('step 4: relay reports need the token, show in /health and survive a new core', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sr-step4-'));
  const cfg: Config = { ...loadConfig({ SOLOMONS_RING_DATA: dataDir }), port: 0, commonGlossary: join(dataDir, 'none.txt') };
  let core = await startCore(cfg, { log: () => {}, backend: fake });
  try {
    const before = await call(core.port, 'GET', '/health', core.token);
    assert.deepEqual(before.json.relay, { version: null, last_chat_at: null, chats: 0, claude: null, path: null, problem: null });
    assert.equal((await call(core.port, 'POST', '/relay/report', undefined, { event: 'chat', version: '0.6.0' })).status, 401);
    const chat = { event: 'chat', version: '0.6.0', claude: 'C:\\Users\\x\\.local\\bin\\claude.exe', path: 'C:\\Users\\x\\AppData\\Local\\solomons-ring\\bin\\solomons-ring-relay.exe' };
    assert.equal((await call(core.port, 'POST', '/relay/report', core.token, chat)).status, 200);
    const problem = { event: 'problem', version: '0.6.0', kind: 'an assistant message was not recognised by its bytes' };
    assert.equal((await call(core.port, 'POST', '/relay/report', core.token, problem)).status, 200);
    const h = (await call(core.port, 'GET', '/health', core.token)).json.relay;
    assert.equal(h.version, '0.6.0');
    assert.equal(h.chats, 1);
    assert.equal(h.claude, chat.claude);
    assert.equal(h.path, chat.path);
    assert.equal(h.problem.kind, problem.kind);
    assert.ok(Math.abs(h.last_chat_at - Date.now()) < 5000);
    assert.ok(readFileSync(join(dataDir, RELAY_STATE_FILE), 'utf8').includes('"chats": 1'));

    // Invalid reports are refused and change nothing.
    for (const bad of [{ event: 'chat' }, { event: 'chat', version: 'x'.repeat(33) }, { event: 'problem', version: '0.6.0' }, { event: 'other', version: '0.6.0' }, { event: 'chat', version: 'a\nb' }]) {
      assert.equal((await call(core.port, 'POST', '/relay/report', core.token, bad)).status, 400, JSON.stringify(bad));
    }

    // A new core reads the state again.
    core.close('test');
    core = await startCore(cfg, { log: () => {}, backend: fake });
    const again = (await call(core.port, 'GET', '/health', core.token)).json.relay;
    assert.deepEqual([again.chats, again.problem?.kind], [1, problem.kind]);

    // The panel dismisses the problem.
    assert.equal((await call(core.port, 'POST', '/relay/report', core.token, { event: 'clear' })).status, 200);
    assert.equal((await call(core.port, 'GET', '/health', core.token)).json.relay.problem, null);
  } finally {
    core.close('test');
  }
});

test('step 4: a chat of a newer relay clears the problem of an older one', () => {
  const store = new RelayStateStore(mkdtempSync(join(tmpdir(), 'sr-step4-')));
  assert.equal(store.report({ event: 'problem', version: '0.6.0', kind: 'k' }, 1000), null);
  assert.equal(store.report({ event: 'chat', version: '0.6.0' }, 2000), null);
  assert.equal(store.state.problem?.kind, 'k', 'the same version keeps its problem');
  assert.equal(store.report({ event: 'chat', version: '0.6.1' }, 3000), null);
  assert.equal(store.state.problem, null);
  assert.deepEqual([store.state.chats, store.state.last_chat_at, store.state.version], [2, 3000, '0.6.1']);
});

test('step 4 (review): an older relay keeps a newer problem; a problem does not change the last chat', () => {
  const store = new RelayStateStore(mkdtempSync(join(tmpdir(), 'sr-step4-')));
  store.report({ event: 'chat', version: '0.10.0', path: 'C:\\new.exe' }, 1000);
  store.report({ event: 'problem', version: '0.10.0', kind: 'k' }, 2000);
  // A chat of 0.9.0 (started before the update): numbers, not text, decide (0.9 < 0.10).
  store.report({ event: 'chat', version: '0.9.0', path: 'C:\\old.exe' }, 3000);
  assert.equal(store.state.problem?.kind, 'k');
  store.report({ event: 'problem', version: '0.11.0', kind: 'k2' }, 4000);
  assert.deepEqual([store.state.version, store.state.path, store.state.problem?.version], ['0.9.0', 'C:\\old.exe', '0.11.0']);
});
