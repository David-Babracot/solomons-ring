// Step 2a: the HTTP API of the core and its access checks (token, Host, Origin), shutdown,
// cache limits and clearing, and the fallback to the last valid settings.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startCore, type Core } from '../src/app.ts';
import type { Backend, PieceRequest, Translation } from '../src/backends/backend.ts';
import { Store } from '../src/cache.ts';
import { LAST_GOOD_SETTINGS, loadConfig, TOKEN_FILE, type Config } from '../src/config.ts';

const fake: Backend = {
  cacheId: 'fake|app',
  maxConcurrency: 1,
  remote: false,
  attempts: (f) => [f],
  warm() {},
  status: () => ({ type: 'fake' }),
  async stop() {},
  stopSync() {},
  translate: async (req: PieceRequest): Promise<Translation> => ({ text: `訳:${req.text}`, truncated: false }),
};

async function start(over: Partial<Config> = {}): Promise<{ core: Core; cfg: Config; exits: number[] }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'sr-app-'));
  const base = loadConfig({ SOLOMONS_RING_DATA: dataDir });
  const cfg: Config = { ...base, port: 0, commonGlossary: join(dataDir, 'none.txt'), ...over };
  const exits: number[] = [];
  const core = await startCore(cfg, { log: () => {}, backend: fake, onExit: (c) => exits.push(c) });
  return { core, cfg, exits };
}

/** A request with exact headers (fetch would set Host itself). */
function call(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

test('app: health is open; everything else needs the token from core.token', async () => {
  const { core, cfg } = await start();
  try {
    const token = readFileSync(join(cfg.dataDir, TOKEN_FILE), 'utf8');
    assert.equal(token, core.token);
    assert.match(token, /^[0-9a-f]{64}$/);
    const h = await call(core.port, 'GET', '/health');
    assert.deepEqual([h.status, h.json.name, h.json.auth, h.json.language], [200, 'solomons-ring-core', 'required', 'ja']);
    // Review after step 4: without the token only the open part (no paths, no translator details).
    assert.deepEqual([h.json.backend, h.json.settings, h.json.relay, h.json.owner_pid], [undefined, undefined, undefined, undefined]);
    assert.equal((await call(core.port, 'GET', '/health', bearer('0'.repeat(64)))).json.settings, undefined);
    const full = await call(core.port, 'GET', '/health', bearer(token));
    assert.equal(full.json.settings.problems.length, 0);
    assert.equal(full.json.backend.type, 'fake');
    const body = JSON.stringify({ text: 'Hello.' });
    assert.equal((await call(core.port, 'POST', '/translate', {}, body)).status, 401);
    assert.equal((await call(core.port, 'POST', '/translate', bearer('0'.repeat(64)), body)).status, 401);
    assert.equal((await call(core.port, 'GET', '/stats', {})).status, 401);
    const ok = await call(core.port, 'POST', '/translate', bearer(token), body);
    assert.deepEqual([ok.status, ok.json.text, ok.json.language, ok.json.mark], [200, '訳:Hello.', 'ja', '〔未訳〕']);
  } finally {
    core.close('test');
  }
});

test('app: a wrong Host or any Origin is refused, also for /health', async () => {
  const { core } = await start();
  try {
    assert.equal((await call(core.port, 'GET', '/health', { host: 'evil.example:80' })).status, 403);
    assert.equal((await call(core.port, 'GET', '/health', { host: `localhost:${core.port}` })).status, 200);
    const r = await call(core.port, 'POST', '/translate', { ...bearer(core.token), origin: 'https://evil.example' }, JSON.stringify({ text: 'Hi.' }));
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'requests from web pages are refused');
  } finally {
    core.close('test');
  }
});

test('app: transition serves requests without a token, never a wrong token', async () => {
  const { core } = await start({ auth: 'transition' });
  try {
    assert.equal((await call(core.port, 'POST', '/translate', {}, JSON.stringify({ text: 'Hi.' }))).status, 200);
    assert.equal((await call(core.port, 'POST', '/translate', bearer('x'), JSON.stringify({ text: 'Hi.' }))).status, 401);
    const h = await call(core.port, 'GET', '/health', bearer(core.token));
    assert.deepEqual([h.json.auth, h.json.tokenless_requests], ['transition', 1]);
  } finally {
    core.close('test');
  }
});

test('app: bad JSON is 400, a huge body is 413', async () => {
  const { core } = await start();
  try {
    assert.equal((await call(core.port, 'POST', '/translate', bearer(core.token), '{ text')).status, 400);
    const huge = JSON.stringify({ text: 'x'.repeat(5 * 1024 * 1024) });
    const r = await call(core.port, 'POST', '/translate', bearer(core.token), huge).catch(() => ({ status: 413, json: undefined }));
    assert.equal(r.status, 413);
  } finally {
    core.close('test');
  }
});

test('app: cache clear, and shutdown keeps the model by default and removes the token file', async () => {
  const { core, cfg, exits } = await start();
  await call(core.port, 'POST', '/translate', bearer(core.token), JSON.stringify({ text: 'Hello.' }));
  const cleared = await call(core.port, 'POST', '/cache/clear', bearer(core.token));
  assert.deepEqual([cleared.status, cleared.json.translations], [200, 1]);
  assert.equal((await call(core.port, 'POST', '/shutdown', {}, '{}')).status, 401);
  let stopped = false;
  const realStop = fake.stopSync;
  fake.stopSync = () => {
    stopped = true;
  };
  try {
    assert.equal((await call(core.port, 'POST', '/shutdown', bearer(core.token), '{}')).status, 200);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(exits, [0]);
    assert.equal(stopped, false);
    assert.equal(existsSync(join(cfg.dataDir, TOKEN_FILE)), false);
  } finally {
    fake.stopSync = realStop;
  }
});

test('app: /owner sets the worker that owns the core (token required)', async () => {
  const { core } = await start();
  try {
    assert.equal((await call(core.port, 'POST', '/owner', {}, JSON.stringify({ pid: 123 }))).status, 401);
    assert.equal((await call(core.port, 'POST', '/owner', bearer(core.token), JSON.stringify({ pid: 'x' }))).status, 400);
    const r = await call(core.port, 'POST', '/owner', bearer(core.token), JSON.stringify({ pid: process.pid }));
    assert.deepEqual([r.status, r.json.owner_pid], [200, process.pid]);
    assert.equal((await call(core.port, 'GET', '/health', bearer(core.token))).json.owner_pid, process.pid);
  } finally {
    core.close('test');
  }
});

test('app: a second core on the same port ends without touching the token of the first', async () => {
  const { core, cfg } = await start();
  try {
    const exits: number[] = [];
    await assert.rejects(startCore({ ...cfg, port: core.port }, { log: () => {}, backend: fake, onExit: (c) => exits.push(c) }));
    assert.deepEqual(exits, [0]);
    assert.equal(readFileSync(join(cfg.dataDir, TOKEN_FILE), 'utf8'), core.token);
  } finally {
    core.close('test');
  }
});

test('store: trim keeps the translations used last, clear empties the text tables', async () => {
  const s = new Store(':memory:');
  const tick = () => new Promise((r) => setTimeout(r, 3));
  for (let i = 0; i < 5; i++) {
    s.put(`k${i}`, `out${i}`, []);
    await tick();
  }
  s.get('k0'); // used now: stays
  for (let i = 0; i < 3; i++) s.failure('src', 'out', ['x']);
  const r = s.trim(2);
  assert.equal(r.translations, 3);
  assert.ok(s.get('k0'));
  assert.equal(s.get('k1'), undefined);
  assert.deepEqual(s.clear(), { translations: 2, failures: 3 });
  assert.equal(s.get('k0'), undefined);
});

test('settings: a broken file falls back to the last valid settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-cfg-'));
  writeFileSync(join(dir, LAST_GOOD_SETTINGS), JSON.stringify({ port: 8799, language: 'de' }));
  writeFileSync(join(dir, 'settings.json'), '{ "port": ');
  const c = loadConfig({ SOLOMONS_RING_DATA: dir });
  assert.deepEqual([c.port, c.language], [8799, 'de']);
  assert.equal(c.settingsProblems.length, 2);
  assert.match(c.settingsProblems[1], /using the last valid settings/);
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ auth: 'open', cacheMaxEntries: 50 }));
  const d = loadConfig({ SOLOMONS_RING_DATA: dir });
  assert.deepEqual([d.auth, d.cacheMaxEntries, d.port], ['required', 50, 8790]);
  assert.deepEqual(d.settingsProblems, ['auth: expected "required" or "transition", ignored']);
});
