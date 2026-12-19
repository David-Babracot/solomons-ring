// The start race of 2026-12-08 (report of Argus, 2026-12-09): two programs each started a PLaMo
// server on port 8095, because a server that still loads does not answer /props.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LlamaServerBackend, serverEnv } from '../src/backends/llama-server.ts';
import { loadConfig, type LlamaServerSettings } from '../src/config.ts';

function settings(over: Partial<LlamaServerSettings>): { cfg: LlamaServerSettings; dataDir: string } {
  const dataDir = mkdtempSync(join(tmpdir(), 'sr-race-'));
  const base = loadConfig({ SOLOMONS_RING_DATA: dataDir }).backend as LlamaServerSettings;
  return { cfg: { ...base, scanPorts: [], port: 1, pollMs: 20, ...over }, dataDir };
}

async function listen(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: (server.address() as AddressInfo).port };
}

/** A fake llama-server: /health says "Loading model" for the first `loadingFor` checks. */
function fakeLlama(loadingFor: number, model = 'plamo-3-translate-31b-Q4_K_M.gguf', slots?: unknown) {
  let checks = 0;
  return listen((req, res) => {
    const ready = checks >= loadingFor;
    if (req.url === '/health') {
      checks++;
      if (!ready) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        return res.end('{"error":{"message":"Loading model","type":"unavailable_error","code":503}}');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('{"status":"ok"}');
    }
    if (req.url === '/props' && ready) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ model_path: model }));
    }
    if (req.url === '/slots' && ready && slots !== undefined) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(slots));
    }
    res.writeHead(503).end();
  });
}

test('start race: a PLaMo server that is still loading is waited for and borrowed', async () => {
  const fake = await fakeLlama(5);
  try {
    // No server or model is set: a start would fail, so only a borrow can succeed.
    const { cfg, dataDir } = settings({ scanPorts: [fake.port] });
    const b = new LlamaServerBackend(cfg, dataDir, () => {});
    assert.equal(await b.ensure(), `http://127.0.0.1:${fake.port}`);
    assert.deepEqual([b.status().state, b.status().own], ['ready', false]);
    // The fake has no /slots: whether it runs with a draft is unknown.
    assert.equal(b.status().draft, null);
    // The start lock is gone after the search.
    assert.equal(existsSync(join(dataDir, 'plamo-start.lock')), false);
  } finally {
    fake.server.close();
  }
});

test('draft: a found server reports its draft through /slots (core 0.14.1; before, always null)', async () => {
  for (const [slots, want] of [
    [[{ id: 0, speculative: true }], true],
    [[{ id: 0, speculative: false }], false],
    [{ error: 'not a list' }, null],
  ] as const) {
    const fake = await fakeLlama(0, undefined, slots);
    try {
      const { cfg, dataDir } = settings({ scanPorts: [fake.port] });
      const logs: string[] = [];
      const b = new LlamaServerBackend(cfg, dataDir, (m) => logs.push(m));
      await b.ensure();
      assert.equal(b.status().draft, want);
      assert.ok(logs.some((m) => m.includes(`draft ${want === null ? 'unknown' : want ? 'on' : 'off'}`)));
    } finally {
      fake.server.close();
    }
  }
});

test('adopt: a new core takes over the server of an earlier core, and stops it when idle (0.16.2)', async () => {
  const fake = await fakeLlama(0);
  // Stands for the llama-server process: the idle stop ends it.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
  try {
    const { cfg, dataDir } = settings({ scanPorts: [fake.port], port: fake.port, idleMs: 300 });
    const b = new LlamaServerBackend(cfg, dataDir, () => {});
    // No process id of an earlier core: nothing happens.
    await b.adopt();
    assert.equal(b.status().state, 'off');
    writeFileSync(join(dataDir, 'plamo.pid'), String(child.pid));
    const ended = new Promise((r) => child.once('exit', r));
    await b.adopt();
    assert.deepEqual([b.status().state, b.status().own, b.status().pid], ['ready', true, child.pid]);
    // The idle timer does not keep a process alive, so the test waits with a timer of its own.
    const limit = setTimeout(() => {}, 15_000);
    await ended;
    clearTimeout(limit);
    assert.ok(child.signalCode !== null || child.exitCode !== null);
  } finally {
    child.kill();
    fake.server.close();
  }
});

test('adopt: never starts a server, and ignores a process id that another program has now', async () => {
  const other = await listen((_req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"ok"}'));
  try {
    for (const port of [1, other.port]) {
      const { cfg, dataDir } = settings({ port, scanPorts: [port] });
      writeFileSync(join(dataDir, 'plamo.pid'), String(process.pid));
      const b = new LlamaServerBackend(cfg, dataDir, () => {});
      await b.adopt();
      assert.deepEqual([b.status().state, b.status().last_error], ['off', null]);
    }
  } finally {
    other.server.close();
  }
});

test('the own server keeps no model copy and no prompt store in main memory (0.16.2)', () => {
  assert.deepEqual(serverEnv({ PATH: 'x' }), { LLAMA_ARG_LOAD_MODE: 'none', LLAMA_ARG_CACHE_RAM: '0', PATH: 'x' });
  assert.equal(serverEnv({ LLAMA_ARG_CACHE_RAM: '1024' }).LLAMA_ARG_CACHE_RAM, '1024');
});

test('start race: a loading server that is not PLaMo is not borrowed', async () => {
  const fake = await fakeLlama(2, 'some-other-model.gguf');
  try {
    const { cfg, dataDir } = settings({ scanPorts: [fake.port] });
    await assert.rejects(new LlamaServerBackend(cfg, dataDir, () => {}).ensure(), /backend\.server or backend\.model is not set/);
  } finally {
    fake.server.close();
  }
});

test('start race: the core does not start on a port that another server holds', async () => {
  const other = await listen((_req, res) => res.writeHead(200).end('{"status":"ok"}'));
  try {
    const dir = mkdtempSync(join(tmpdir(), 'sr-race-files-'));
    const server = join(dir, 'llama-server.exe');
    const model = join(dir, 'model.gguf');
    writeFileSync(server, '');
    writeFileSync(model, '');
    const { cfg, dataDir } = settings({ port: other.port, server, model });
    await assert.rejects(new LlamaServerBackend(cfg, dataDir, () => {}).ensure(), /is used by another server that is not PLaMo/);
  } finally {
    other.server.close();
  }
});

test('start race: a core waits for the start lock of another live process, and removes a stale one', async () => {
  const fake = await fakeLlama(0);
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
  try {
    const { cfg, dataDir } = settings({ scanPorts: [fake.port] });
    const lock = join(dataDir, 'plamo-start.lock');
    writeFileSync(lock, JSON.stringify({ pid: holder.pid, at: Date.now() }));
    const logs: string[] = [];
    const b = new LlamaServerBackend(cfg, dataDir, (m) => logs.push(m));
    let done = false;
    const p = b.ensure().then((u) => {
      done = true;
      return u;
    });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(done, false, 'the core must wait while another live process holds the lock');
    holder.kill();
    await new Promise((r) => holder.once('exit', r));
    // The holder ended without removing its lock: the lock is stale now.
    assert.equal(await p, `http://127.0.0.1:${fake.port}`);
    assert.ok(logs.some((m) => m.includes('is starting PLaMo; waiting')));
    assert.ok(logs.some((m) => m.includes('stale PLaMo start lock')));
    assert.equal(existsSync(lock), false);
  } finally {
    holder.kill();
    fake.server.close();
  }
});
