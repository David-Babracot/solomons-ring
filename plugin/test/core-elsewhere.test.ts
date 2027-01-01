// Core 0.21.0: one core for one data folder, and the worker stops a core on the port of the
// settings before. Real cores: in this process, and as processes of their own.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Backend } from '../../core/src/backends/backend.ts';
import { startCore, type Core } from '../../core/src/app.ts';
import { loadConfig, TOKEN_FILE, type Config } from '../../core/src/config.ts';
import { LOCK_FILE } from '../../core/src/data-folder.ts';
import { readRunning, RUNNING_FILE } from '../../core/src/running.ts';
import { holderOf, portOfRelaySettings, stopCoresElsewhere } from '../core-elsewhere.ts';
import { relayConfig } from '../relay-setup.ts';

const backend: Backend = {
  cacheId: 'fake',
  maxConcurrency: 1,
  remote: false,
  usesGlossary: false,
  warm() {},
  status: () => ({ type: 'fake' }),
  async stop() {},
  stopSync() {},
  translate: async (req) => ({ text: `訳:${req.text}`, truncated: false }),
} as Backend;

const folder = () => mkdtempSync(join(tmpdir(), 'sr-folder-'));
const config = (dataDir: string): Config => ({ ...loadConfig({ SOLOMONS_RING_DATA: dataDir }), port: 0, commonGlossary: join(dataDir, 'none.txt') });
const begin = (dataDir: string, lockWaitMs = 0, exits: number[] = []): Promise<Core> =>
  startCore(config(dataDir), { log: () => {}, backend, env: {}, lockWaitMs, onExit: (c) => exits.push(c) });
const token = (dir: string) => readFileSync(join(dir, TOKEN_FILE), 'utf8');
const health = async (port: number) => {
  try {
    return (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as { name: string; pid: number };
  } catch {
    return undefined;
  }
};
/** Waits for a condition, at most 20 s: never a fixed time. */
async function until<T>(what: () => Promise<T | undefined | false>): Promise<T> {
  const end = Date.now() + 20_000;
  for (;;) {
    const r = await what();
    if (r) return r;
    if (Date.now() > end) throw new Error('the condition did not come true within 20 s');
    await new Promise((f) => setTimeout(f, 50));
  }
}
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

test('worker: nothing that it loads needs node:sqlite, which its runtime (Bun) may not have', () => {
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of readFileSync(file, 'utf8').matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from '([^']+)'/gm)) {
      assert.notEqual(m[1], 'node:sqlite', file);
      if (m[1].startsWith('.')) visit(join(file, '..', m[1]));
    }
  };
  visit(fileURLToPath(new URL('../worker.ts', import.meta.url)));
  assert.ok(seen.size > 15, String(seen.size));
});

test('data folder: a second core on another port ends and leaves the first one its token', async () => {
  const dir = folder();
  const first = await begin(dir);
  try {
    const exits: number[] = [];
    await assert.rejects(begin(dir, 0, exits), /another core uses the data folder/);
    assert.deepEqual(exits, [0]);
    assert.equal(token(dir), first.token);
    assert.deepEqual(readRunning(dir), { port: first.port, pid: process.pid });
    // Another folder is another core.
    (await begin(folder())).close('test');
  } finally {
    first.close('test');
  }
  assert.equal(existsSync(join(dir, RUNNING_FILE)), false);
});

test('data folder: a new core waits for the one before it to end', async () => {
  const dir = folder();
  const first = await begin(dir);
  const next = begin(dir, 20_000);
  setTimeout(() => first.close('test'), 300);
  const second = await next;
  assert.equal(token(dir), second.token);
  second.close('test');
});

test('data folder: a start that fails gives the folder back', async () => {
  const dir = folder();
  const busy = createServer();
  await new Promise<void>((r) => busy.listen(0, '127.0.0.1', r));
  const port = (busy.address() as AddressInfo).port;
  await assert.rejects(startCore({ ...config(dir), port }, { log: () => {}, backend, env: {}, lockWaitMs: 0 }), /EADDRINUSE/);
  busy.close();
  (await begin(dir)).close('test');
});

test('elsewhere: the core on the earlier port stops, from core.json or from the ports of the worker', async () => {
  for (const known of ['core.json', 'worker']) {
    const dir = folder();
    const exits: number[] = [];
    const old = await begin(dir, 0, exits);
    // A core before 0.21.0 writes no core.json.
    if (known === 'worker') rmSync(join(dir, RUNNING_FILE));
    const logs: string[] = [];
    assert.equal(await stopCoresElsewhere({ dataDir: dir, port: 0, before: known === 'worker' ? [old.port] : [], log: (m) => logs.push(m) }), undefined);
    assert.deepEqual(exits, [0], known);
    assert.match(logs.join(), /is stopped/);
    (await begin(dir)).close('test');
  }
});

test('elsewhere: a core of another data folder, the core of the settings and an old entry stay as they are', async () => {
  const [mine, theirs] = [folder(), folder()];
  const exits: number[] = [];
  const own = await begin(mine, 0, exits);
  const other = await begin(theirs, 0, exits);
  try {
    assert.equal(await stopCoresElsewhere({ dataDir: mine, port: own.port, before: [own.port, other.port], log: () => {} }), undefined);
    assert.deepEqual(exits, []);
    writeFileSync(join(mine, RUNNING_FILE), JSON.stringify({ port: await freePort(), pid: 1 }));
    assert.equal(await stopCoresElsewhere({ dataDir: mine, port: own.port, before: [], log: () => {} }), undefined);
    // Without our token file nothing proves that the core there is ours: no wait, no error.
    const lone = folder();
    writeFileSync(join(lone, RUNNING_FILE), JSON.stringify({ port: other.port, pid: 1 }));
    assert.equal(await stopCoresElsewhere({ dataDir: lone, port: 0, before: [], log: () => {} }), undefined);
    assert.deepEqual(exits, []);
    writeFileSync(join(mine, RUNNING_FILE), 'not json');
    assert.equal(readRunning(mine), undefined);
  } finally {
    own.close('test');
    other.close('test');
  }
});

test('processes: a changed port replaces the core, and a killed core does not block the folder', async () => {
  const dir = folder();
  const server = fileURLToPath(new URL('../../core/src/server.ts', import.meta.url));
  const env: Record<string, string | undefined> = { ...process.env, SOLOMONS_RING_DATA: dir };
  delete env.SOLOMONS_RING_SETTINGS;
  delete env.SOLOMONS_RING_OWNER_PID;
  const run = async (port: number) => {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ port }));
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', server], { env, stdio: 'ignore' });
    const ended = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
    return { child, ended };
  };
  const [a, b, c] = [await freePort(), await freePort(), await freePort()];
  const children = [];
  try {
    const first = await run(a);
    children.push(first.child);
    await until(() => health(a));
    // The settings name another port now: the new core would wait and end.
    const refused = await run(b);
    children.push(refused.child);
    assert.equal(await refused.ended, 0);
    assert.equal((await health(a))?.pid, first.child.pid);
    // What the worker does.
    assert.equal(await stopCoresElsewhere({ dataDir: dir, port: b, before: [], log: () => {} }), undefined);
    const second = await run(b);
    children.push(second.child);
    assert.equal((await until(() => health(b))).pid, second.child.pid);
    assert.equal(await first.ended, 0);
    assert.equal(await health(a), undefined);
    // An abrupt end leaves core.json, but no lock.
    second.child.kill('SIGKILL');
    await second.ended;
    assert.equal(readRunning(dir)?.port, b);
    assert.equal(await stopCoresElsewhere({ dataDir: dir, port: c, before: [], log: () => {} }), undefined);
    const third = await run(c);
    children.push(third.child);
    assert.equal((await until(() => health(c))).pid, third.child.pid);
  } finally {
    for (const child of children) child.kill('SIGKILL');
  }
});

test('data folder: a lock file that cannot be used stops the start with a reason', async () => {
  const dir = folder();
  mkdirSync(join(dir, LOCK_FILE));
  const logs: string[] = [];
  const exits: number[] = [];
  await assert.rejects(startCore(config(dir), { log: (m) => logs.push(m), backend, env: {}, lockWaitMs: 0, onExit: (c) => exits.push(c) }), /cannot be locked/);
  assert.deepEqual([exits, existsSync(join(dir, TOKEN_FILE)), logs.some((l) => l.includes(LOCK_FILE))], [[1], false, true]);
});

test('data folder: a port in use ends the start before the database is touched', async () => {
  const dir = folder();
  const busy = createServer();
  await new Promise<void>((r) => busy.listen(0, '127.0.0.1', r));
  await assert.rejects(startCore({ ...config(dir), port: (busy.address() as AddressInfo).port }, { log: () => {}, backend, env: {}, lockWaitMs: 0 }), /EADDRINUSE/);
  assert.equal(existsSync(join(dir, 'core.sqlite')), false);
  // The worker stops no old core for a port that it cannot use.
  const old = await begin(dir);
  const exits: number[] = [];
  old.server.once('close', () => exits.push(0));
  assert.match(String(await stopCoresElsewhere({ dataDir: dir, port: (busy.address() as AddressInfo).port, before: [], log: () => {} })), /is in use/);
  assert.deepEqual(exits, []);
  old.close('test');
  busy.close();
});

test('elsewhere: the port of the last worker, and the name of a core that hangs', () => {
  const dir = folder();
  const file = join(dir, 'relay.cfg');
  for (const platform of ['win32', 'darwin'] as const) {
    writeFileSync(file, relayConfig({ dataDir: dir, binDir: dir, port: 8123, paused: false, fold: true }, platform));
    assert.equal(portOfRelaySettings(file), 8123, platform);
  }
  assert.equal(portOfRelaySettings(join(dir, 'none')), undefined);
  assert.equal(holderOf(dir), undefined);
  writeFileSync(join(dir, RUNNING_FILE), JSON.stringify({ port: 8790, pid: process.pid, starting: true }));
  assert.match(String(holderOf(dir)), new RegExp(`process ${process.pid}, port 8790`));
});
