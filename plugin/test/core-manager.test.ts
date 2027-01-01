// Step 2b: the worker's core manager against a simulated world (no Orca, no processes).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { VERSION } from '../../core/src/version.ts';
import { CoreManager, statusOf, type Health, type ManagerDeps } from '../core-manager.ts';
import { format } from '../i18n.ts';

const ME = 4242;

/** A fake machine: `core` is what answers on the port; actions change it. */
function world(start: Health | undefined, opts: { shutdownCode?: number; spawnAnswers?: boolean; spawnVersion?: string } = {}) {
  const w = {
    core: start as Health | undefined,
    posts: [] as Array<{ path: string; body: unknown }>,
    spawns: 0,
    logs: [] as string[],
  };
  const deps: ManagerDeps = {
    version: '1.0.0',
    ownerPid: ME,
    health: async () => (w.core ? { ...w.core } : undefined),
    post: async (path, body) => {
      w.posts.push({ path, body });
      if (!w.core) return 0;
      if (path === '/shutdown') {
        const code = opts.shutdownCode ?? 200;
        if (code === 200) w.core = undefined;
        return code;
      }
      if (path === '/owner') {
        w.core = { ...w.core, owner_pid: (body as { pid: number }).pid };
        return 200;
      }
      return 404;
    },
    spawnCore: () => {
      w.spawns++;
      if (opts.spawnAnswers !== false) w.core = { name: 'solomons-ring-core', version: opts.spawnVersion ?? '1.0.0', pid: 900 + w.spawns, owner_pid: ME };
    },
    sleep: async () => {},
    log: (m) => w.logs.push(m),
  };
  return { w, m: new CoreManager(deps) };
}

const core = (version: string, extra: Partial<Health> = {}): Health => ({ name: 'solomons-ring-core', version, pid: 77, owner_pid: null, ...extra });

test('manager: a running core of the same version is adopted and gets this worker as owner', async () => {
  const { w, m } = world(core('1.0.0'));
  const s = await m.ensure();
  assert.equal(s.kind, 'ready');
  assert.deepEqual(w.posts, [{ path: '/owner', body: { pid: ME } }]);
  assert.equal(w.spawns, 0);
  // Already owned: nothing to send.
  w.posts.length = 0;
  await m.ensure();
  assert.deepEqual(w.posts, []);
});

test('manager: a core of another version is stopped (model kept) and replaced', async () => {
  const { w, m } = world(core('0.9.0'));
  const s = await m.ensure();
  assert.equal(s.kind, 'ready');
  assert.deepEqual(w.posts[0], { path: '/shutdown', body: { keep_model: true } });
  assert.equal(w.spawns, 1);
  assert.equal(s.kind === 'ready' && s.health.version, '1.0.0');
});

test('manager: a core that refuses /shutdown is never ended by the pid from /health (review after step 4)', async () => {
  const { w, m } = world(core('0.8.0', { pid: 55 }), { shutdownCode: 404 });
  const s = await m.ensure();
  assert.match((s as { reason: string }).reason, /does not stop/);
  assert.equal(w.core?.pid, 55, 'still there: nothing was killed');
  assert.equal(w.spawns, 0);
});

test('manager: restart waits for a running start, and a check during the restart does not change the state', async () => {
  const { w, m } = world(undefined);
  const first = m.ensure();
  const again = m.restart();
  assert.equal(m.working, true);
  m.refresh({ name: 'solomons-ring-core', version: 'stale' });
  assert.notEqual(m.state.kind === 'ready' && m.state.health.version, 'stale');
  assert.equal((await first).kind, 'ready');
  const s = await again;
  assert.equal(s.kind, 'ready');
  // One start, then one stop and one start: never two at the same time.
  assert.equal(w.spawns, 2);
  assert.equal(w.posts.filter((p) => p.path === '/shutdown').length, 1);
  assert.equal(m.working, false);
});

test('manager: nothing runs, so the worker starts the core', async () => {
  const { w, m } = world(undefined);
  assert.equal((await m.ensure()).kind, 'ready');
  assert.equal(w.spawns, 1);
});

test('manager: failures are reported, never hidden', async () => {
  const silent = world(undefined, { spawnAnswers: false });
  const s1 = await silent.m.ensure();
  assert.deepEqual(s1, { kind: 'failed', reason: 'the core did not answer within 20 s; see core.log' });
  const other = world({ name: 'unknown' });
  const s2 = await other.m.ensure();
  assert.deepEqual(s2, { kind: 'failed', reason: 'another program answers on the core port' });
  assert.equal(other.w.spawns, 0);
  const wrong = world(undefined, { spawnVersion: '0.1.0' });
  assert.match(((await wrong.m.ensure()) as { reason: string }).reason, /started instead of 1\.0\.0/);
  const stubborn = world(core('0.9.0', { pid: 66 }), { shutdownCode: 500 });
  assert.match(((await stubborn.m.ensure()) as { reason: string }).reason, /does not stop/);
  assert.equal(stubborn.w.spawns, 0);
});

test('manager: a core on the earlier port is stopped before the start; when it stays, nothing starts', async () => {
  const { w, m } = world(undefined);
  const steps: string[] = [];
  const deps = (m as unknown as { deps: ManagerDeps }).deps;
  deps.stopElsewhere = async () => (steps.push(`stop, ${w.spawns} started`), undefined);
  assert.equal((await m.restart()).kind, 'ready');
  assert.deepEqual(steps, ['stop, 0 started']);
  // Our core answers: nothing to look for.
  await m.ensure();
  assert.equal(steps.length, 1);
  w.core = undefined;
  deps.stopElsewhere = async () => 'the core on the earlier port 1 does not stop';
  const s = await m.ensure();
  assert.match((s as { reason: string }).reason, /earlier port 1 does not stop/);
  assert.equal(w.spawns, 1);
});

test('manager: a core that hangs at its start is ended; one that ends at once is reported with the holder', async () => {
  for (const hangs of [true, false]) {
    const { m } = world(undefined, { spawnAnswers: false });
    const deps = (m as unknown as { deps: ManagerDeps }).deps;
    let [kills, sleeps] = [0, 0];
    deps.sleep = async () => void sleeps++;
    deps.spawnCore = () => ({ ended: () => !hangs, kill: () => void kills++ });
    deps.holder = () => 'another core (process 7) holds the data folder';
    const s = (await m.ensure()) as { reason: string };
    assert.deepEqual([s.reason, kills, sleeps], hangs ? ['the core did not answer within 20 s; see core.log', 1, 80] : ['another core (process 7) holds the data folder', 0, 8]);
  }
});

test('manager: when no core starts with the new settings, the old ones stay in use, with a note', async () => {
  const { w, m } = world(core('1.0.0'));
  const deps = (m as unknown as { deps: ManagerDeps }).deps;
  const { spawnCore } = deps;
  let port = 'old';
  deps.spawnCore = () => {
    if (port === 'new') throw new Error('the port is not allowed');
    return spawnCore();
  };
  const change = () => ((port = 'new'), () => void (port = 'old'));
  const s = await m.restart(change);
  assert.deepEqual([s.kind, port, w.spawns], ['ready', 'old', 1]);
  assert.match((s as { note: string }).note, /old ones stay in use: the port is not allowed/);
  // The regular check keeps the note; a restart that works ends it.
  m.refresh(core('1.0.0'));
  assert.match((m.state as { note: string }).note, /old ones stay in use/);
  assert.equal('note' in (await m.restart()), false);
  // The same settings: nothing to go back to.
  deps.spawnCore = () => {
    throw new Error('no program');
  };
  assert.deepEqual(await m.restart(() => undefined), { kind: 'failed', reason: 'no program' });
});

test('manager: new settings count only after a start that still runs', async () => {
  const { w, m } = world(undefined);
  const deps = (m as unknown as { deps: ManagerDeps }).deps;
  const steps: string[] = [];
  const { spawnCore, sleep } = deps;
  deps.spawnCore = () => (steps.push('start'), spawnCore());
  deps.sleep = async (ms) => (steps.push('wait'), sleep(ms));
  const first = m.ensure();
  const again = m.restart(() => void steps.push('change'));
  await Promise.all([first, again]);
  assert.deepEqual(steps, ['start', 'wait', 'change', 'start', 'wait']);
  assert.equal(w.spawns, 2);
});

test('manager: two calls at the same time run once', async () => {
  const { w, m } = world(undefined);
  const [a, b] = await Promise.all([m.ensure(), m.ensure()]);
  assert.equal(a, b);
  assert.equal(w.spawns, 1);
});

test('manager: restart stops the core and starts it again', async () => {
  const { w, m } = world(core('1.0.0'));
  await m.ensure();
  const s = await m.restart();
  assert.equal(s.kind, 'ready');
  assert.equal(w.spawns, 1);
  assert.ok(w.posts.some((p) => p.path === '/shutdown'));
});

test('status bar: the text and the tone follow the state, in the language of the string file', () => {
  const en = JSON.parse(readFileSync(new URL('../locales/en.json', import.meta.url), 'utf8'));
  const ja = JSON.parse(readFileSync(new URL('../locales/ja.json', import.meta.url), 'utf8'));
  const tr = (strings: Record<string, string>) => (key: string, vars: Record<string, string | number> = {}) =>
    format(strings[key] ?? key, vars);
  const t = tr(en);
  assert.equal(statusOf({ kind: 'starting' }, t).tone, 'neutral');
  const failed = statusOf({ kind: 'failed', reason: 'x' }, t);
  assert.deepEqual([failed.tone, failed.tooltip.split('\n')[0]], ['danger', 'The translation service does not run: x']);
  const ok = statusOf({ kind: 'ready', health: core('1.0.0', { backend: { type: 'llama-server', state: 'ready', remote: false } }) }, t);
  assert.deepEqual([ok.tone, ok.text, ok.icon], ['success', 'Solomon', 'book']);
  assert.match(ok.tooltip, /Translator: llama-server \(ready\)/);
  const warn = statusOf({ kind: 'ready', health: core('1.0.0', { backend: { type: 'openai-compatible', state: 'error', remote: true, last_error: 'answered 401' } }) }, t);
  assert.deepEqual([warn.tone, warn.icon], ['warning', 'warning']);
  assert.equal(failed.icon, 'error');
  assert.match(warn.tooltip, /The text of replies and translated documents leaves this PC/);
  assert.match(warn.tooltip, /answered 401/);
  const paused = statusOf({ kind: 'ready', health: core('1.0.0') }, t, { paused: true });
  // Step 5c: while paused, gray with the pause icon, and still the name.
  assert.deepEqual([paused.tone, paused.text, paused.icon], ['neutral', 'Solomon', 'pause']);
  assert.equal(statusOf({ kind: 'ready', health: core('1.0.0') }, t, { relayProblem: true }).tone, 'warning');
  const updated = statusOf({ kind: 'ready', health: core('1.0.0') }, t, { relayUpdated: true });
  assert.equal(updated.tone, 'warning');
  assert.match(updated.tooltip, /Chats that were already open still use the older version/);
  // Not set up (core 0.12): a warning that says so, not green.
  const fresh = statusOf({ kind: 'ready', health: core('1.0.0', { translate_ready: false, not_ready: 'unconfigured', backend: { state: 'off', type: 'llama-server' } }) }, t);
  assert.equal(fresh.tone, 'warning');
  assert.match(fresh.tooltip, /not set up yet/);
  const jaOk = statusOf({ kind: 'ready', health: core('1.0.0', { backend: { type: 'llama-server', state: 'off' } }) }, tr(ja));
  assert.match(jaOk.tooltip, /翻訳エンジン: llama-server（待機中/);
});

test('strings: ja has every key of en with the same placeholders', () => {
  const en = JSON.parse(readFileSync(new URL('../locales/en.json', import.meta.url), 'utf8'));
  const ja = JSON.parse(readFileSync(new URL('../locales/ja.json', import.meta.url), 'utf8'));
  const ph = (s: string) => [...s.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort().join(' ');
  assert.deepEqual(Object.keys(ja).sort(), Object.keys(en).sort());
  for (const k of Object.keys(en)) assert.equal(ph(ja[k]), ph(en[k]), k);
});

test('version: version.ts and core/package.json agree', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../core/package.json', import.meta.url), 'utf8'));
  assert.equal(VERSION, pkg.version);
});
