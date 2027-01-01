// Plugin 0.10.0: the relay at its stable path. Orca starts every Claude chat through this path, so
// after each error, and at each moment, it must hold what it held before or the complete new file.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { relayVersion } from '../support.ts';
import { RelayError, sha256Of } from '../relay-download.ts';
import { RelayKeeper, type KeeperOptions } from '../relay-keeper.ts';
import { cleanStages, placeRelay, RELAY_EXE, relayAt, type PlaceIo } from '../relay-setup.ts';

const WINDOWS = process.platform === 'win32';
const PLATFORM = WINDOWS ? 'win32-x64' : 'darwin-arm64';
const problem = (code: string) => (e: unknown) => e instanceof RelayError && e.problem === code;
const error = (code: string) => Object.assign(new Error(code), { code });

/** Bytes that look like a program of this test's system. */
function program(text: string): Buffer {
  const b = Buffer.alloc(300);
  if (WINDOWS) {
    b.write('MZ');
    b.writeUInt32LE(100, 60);
    b.write('PE\0\0', 100, 'latin1');
    b.writeUInt16LE(0x8664, 104);
  } else {
    b.writeUInt32LE(0xfeedfacf, 0);
    b.writeUInt32LE(0x0100000c, 4);
  }
  b.write(text, 200);
  return b;
}
const OLD = program('old relay');
const NEW = program('new relay');
const OTHER = program('a build of the user');

function world() {
  const root = mkdtempSync(join(tmpdir(), 'sr-place-'));
  const binDir = join(root, 'data', 'bin');
  const target = join(binDir, RELAY_EXE);
  const put = (data: Buffer) => {
    mkdirSync(binDir, { recursive: true });
    writeFileSync(target, data, { mode: 0o755 });
  };
  const io: Partial<PlaceIo> = { version: async () => '2.0.0', accept: async () => {} };
  const place = (more: Partial<Parameters<typeof placeRelay>[0]> = {}) => placeRelay({ binDir, data: NEW, version: '2.0.0', before: relayAt(target), ...more, io: { ...io, ...more.io } });
  const stages = () => (existsSync(binDir) ? readdirSync(binDir).filter((n) => n.startsWith('.install-')) : []);
  return { root, binDir, target, put, io, place, stages, now: () => (existsSync(target) ? readFileSync(target) : null) };
}

test('place: an empty path, and an older relay; nothing else stays in the folder', async () => {
  const w = world();
  await w.place();
  assert.ok(w.now()!.equals(NEW));
  if (!WINDOWS) assert.equal(statSync(w.target).mode & 0o777, 0o755);
  w.put(OLD);
  await w.place();
  assert.ok(w.now()!.equals(NEW));
  assert.deepEqual(readdirSync(w.binDir), [RELAY_EXE]);
});

test('place: after every error the path holds what it held before', async () => {
  const cases: [string, string, Partial<PlaceIo>][] = [
    ['the program does not start', 'blocked', { version: async () => null }],
    ['another version', 'blocked', { version: async () => '1.0.0' }],
    ['the system refuses it', 'blocked', { accept: async () => { throw new RelayError('blocked'); } }],
    ['a virus scanner takes it after the start', 'blocked', { version: async (exe) => (rmSync(exe), '2.0.0') }],
    ['it changes in the private folder', 'blocked', { version: async (exe) => (writeFileSync(exe, OTHER), '2.0.0') }],
    ['the last step fails', 'failed', { rename: () => { throw error('EIO'); }, link: () => { throw error('EIO'); } }],
  ];
  for (const before of [null, OLD]) {
    for (const [name, code, io] of cases) {
      const w = world();
      if (before) w.put(before);
      await assert.rejects(w.place({ io }), problem(code), name);
      assert.deepEqual([w.now(), w.stages()], [before, []], name);
    }
  }
  const w = world();
  await assert.rejects(w.place({ io: { link: () => { throw error('ENOTSUP'); } } }), problem('no-hard-link'));
  w.put(OLD);
  await assert.rejects(w.place({ io: { rename: () => { throw error('EBUSY'); } } }), problem('in-use'));
  const stop = new AbortController();
  await assert.rejects(w.place({ signal: stop.signal, io: { version: async () => (stop.abort(), '2.0.0') } }), problem('cancelled'));
  assert.deepEqual([w.now(), w.stages()], [OLD, []]);
});

test('place: the file at the path changes while the new one is checked', async () => {
  const during = (w: ReturnType<typeof world>, change: () => void) => w.place({ io: { version: async () => (change(), '2.0.0') } });
  // Another worker installs the same relay: fine.
  for (const before of [null, OLD]) {
    const w = world();
    if (before) w.put(before);
    await during(w, () => w.put(NEW));
    assert.ok(w.now()!.equals(NEW));
  }
  // Something else: it stays.
  for (const before of [null, OLD]) {
    const w = world();
    if (before) w.put(before);
    await assert.rejects(during(w, () => w.put(OTHER)), problem('changed'));
    assert.ok(w.now()!.equals(OTHER));
  }
  // Between the look at the path and the hard link.
  const late = world();
  await assert.rejects(late.place({ io: { link: () => { late.put(OTHER); throw error('EEXIST'); } } }), problem('changed'));
  assert.ok(late.now()!.equals(OTHER));
  // The old file is gone: the new one comes.
  const gone = world();
  gone.put(OLD);
  await during(gone, () => rmSync(gone.target));
  assert.ok(gone.now()!.equals(NEW));
});

test('place: a link or a folder at the path is not touched', async () => {
  const w = world();
  mkdirSync(w.target, { recursive: true });
  await assert.rejects(w.place(), problem('link'));
  assert.ok(statSync(w.target).isDirectory());
  if (WINDOWS) return;
  const l = world();
  mkdirSync(l.binDir, { recursive: true });
  const mine = join(l.root, 'mine');
  writeFileSync(mine, OTHER);
  symlinkSync(mine, l.target);
  await assert.rejects(l.place(), problem('link'));
  assert.ok(readFileSync(mine).equals(OTHER));
});

test('place: twenty workers at the same time leave one complete relay', async () => {
  for (const before of [null, OLD]) {
    const w = world();
    if (before) w.put(before);
    const all = await Promise.allSettled(Array.from({ length: 20 }, () => w.place()));
    assert.ok(w.now()!.equals(NEW));
    assert.deepEqual([all.filter((r) => r.status === 'rejected').length, w.stages()], [0, []]);
  }
});

test('place: a worker that is killed at any moment leaves the old or the new relay', { timeout: 120_000 }, async () => {
  const setup = new URL('../relay-setup.ts', import.meta.url).href;
  const kill = async (when: string, before: Buffer | null) => {
    const w = world();
    if (before) w.put(before);
    writeFileSync(join(w.root, 'new'), NEW);
    const code = `import { placeRelay, relayAt } from ${JSON.stringify(setup)}; import fs from 'node:fs';
      const die = () => process.kill(process.pid, 'SIGKILL'); const when = ${JSON.stringify(when)}; const target = ${JSON.stringify(w.target)};
      const last = (f) => (a, b) => { if (when === 'before') die(); f(a, b); if (when === 'after') die(); };
      await placeRelay({ binDir: ${JSON.stringify(w.binDir)}, data: fs.readFileSync(${JSON.stringify(join(w.root, 'new'))}), version: '2.0.0', before: relayAt(target),
        io: { accept: async () => { if (when === 'written') die(); }, version: async () => '2.0.0', link: last(fs.linkSync), rename: last(fs.renameSync) } });`;
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code], { stdio: 'ignore' });
    await new Promise((r) => child.on('exit', r));
    const expected = when === 'after' ? NEW : before;
    assert.deepEqual(w.now(), expected, `${when}, ${before ? 'an old relay' : 'empty'}`);
    assert.equal(w.stages().length, 1, 'the private folder is left over');
    // The next start removes it, and the next press of the button works.
    cleanStages(w.binDir);
    assert.deepEqual([w.stages(), w.now()], [[], expected]);
    await w.place();
    assert.ok(w.now()!.equals(NEW));
  };
  await Promise.all(['written', 'before', 'after'].flatMap((when) => [kill(when, null), kill(when, OLD)]));
});

test('place: the path is never empty while relays are replaced again and again', { timeout: 60_000 }, async () => {
  const w = world();
  w.put(OLD);
  const stop = join(w.root, 'stop');
  // Another process looks at the path all the time, as a chat that starts at any moment.
  const code = `const fs = require('fs'); let seen = 0, missing = 0, next = 0;
    while (true) { try { fs.lstatSync(${JSON.stringify(w.target)}); seen++; } catch (e) { if (e.code === 'ENOENT') missing++; } if (Date.now() > next) { next = Date.now() + 20; if (fs.existsSync(${JSON.stringify(stop)})) break; } }
    process.stdout.write(JSON.stringify({ seen, missing }));`;
  const watcher = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  watcher.stdout.on('data', (d) => (out += d));
  await new Promise((r) => setTimeout(r, 300));
  let replaced = 0;
  for (let i = 0; i < 200; i++) {
    try {
      await w.place({ data: program(`relay ${i}`) });
      replaced++;
    } catch (e) {
      // Windows may refuse one step while the other process looks; the old file then stays.
      assert.ok(problem('in-use')(e), String(e));
    }
  }
  writeFileSync(stop, '');
  await new Promise((r) => watcher.on('exit', r));
  const { seen, missing } = JSON.parse(out);
  console.log(`replaced ${replaced} of 200, looked ${seen} times, missing ${missing} times`);
  assert.equal(missing, 0);
  assert.ok(replaced > 100 && seen > 1000, `${replaced} replaced, ${seen} looks`);
});

test('place: two processes with different relays: one complete relay stays, and no error but "changed"', { timeout: 60_000 }, async () => {
  const setup = new URL('../relay-setup.ts', import.meta.url).href;
  for (let round = 0; round < 5; round++) {
    const w = world();
    if (round % 2) w.put(OLD);
    const go = join(w.root, 'go');
    const run = async (data: Buffer, n: number) => {
      const file = join(w.root, `new${n}`);
      writeFileSync(file, data);
      const code = `import { placeRelay, relayAt } from ${JSON.stringify(setup)}; import fs from 'node:fs';
        const before = relayAt(${JSON.stringify(w.target)}); const data = fs.readFileSync(${JSON.stringify(file)}); process.stdout.write('ready');
        while (!fs.existsSync(${JSON.stringify(go)})) {}
        try { await placeRelay({ binDir: ${JSON.stringify(w.binDir)}, data, version: null, before, io: { accept: async () => {}, version: async () => '1' } }); process.stdout.write(' ok'); } catch (e) { process.stdout.write(' ' + (e.problem ?? e.message)); }`;
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      const ready = new Promise<void>((r, no) => {
        child.stdout.on('data', (d) => ((out += d), out.includes('ready') && r()));
        child.on('exit', () => no(new Error(`the process ended: ${out}`)));
      });
      const ended = new Promise((r) => child.on('exit', r));
      return { ready, answer: async () => (await ended, out.replace('ready ', '')) };
    };
    const both = await Promise.all([run(NEW, 1), run(OTHER, 2)]);
    await Promise.all(both.map((b) => b.ready));
    writeFileSync(go, '');
    const answers = await Promise.all(both.map((b) => b.answer()));
    const now = w.now()!;
    assert.ok(now.equals(NEW) || now.equals(OTHER), 'one complete file');
    assert.ok(answers.includes('ok') && answers.every((a) => ['ok', 'changed', ...(WINDOWS ? ['in-use'] : [])].includes(a)), answers.join());
    assert.deepEqual(w.stages(), []);
  }
});

// The relay that `cargo build --release` made; the CI builds it before these tests.
const BUILT = fileURLToPath(new URL(`../../relay/target/release/${RELAY_EXE}`, import.meta.url));
const real = { skip: !existsSync(BUILT) && !process.env.RELAY_MUST_BE_BUILT, timeout: 120_000 };

/** A chat through the relay at `exe`: it starts a stand-in for Claude, which ends with its input. */
function chat(exe: string) {
  const child = spawn(exe, ['--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const ended = new Promise<number | null>((r) => (child.on('exit', r), child.on('error', () => r(null))));
  const ready = async () => {
    for (let i = 0; i < 1000 && !out.includes('chat-ready'); i++) await new Promise((r) => setTimeout(r, 20));
    assert.match(out, /chat-ready/);
  };
  return { ready, end: async () => (child.stdin.end(), assert.equal(await ended, 0), out), kill: () => child.kill('SIGKILL') };
}

/** The real relay as the new one, and with other bytes as an old one: both run. */
function realWorld() {
  const w = world();
  const built = readFileSync(BUILT);
  mkdirSync(w.binDir, { recursive: true });
  const claude = join(w.root, 'claude.mjs');
  writeFileSync(claude, "process.stdout.write(JSON.stringify({ type: 'system', text: 'chat-ready' }) + '\\n'); process.stdin.resume(); process.stdin.on('end', () => process.exit(0));");
  writeFileSync(join(w.binDir, 'solomons-ring-relay.cfg'), `claude = ${process.execPath}\nclaude_arg = ${claude}\ncore = 127.0.0.1:9\n`);
  // Windows ignores bytes at the end of a program; macOS wants a signature that fits.
  let old = Buffer.concat([built, Buffer.from('old')]);
  if (!WINDOWS) {
    const signed = join(w.root, 'signed');
    writeFileSync(signed, built, { mode: 0o755 });
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'solomons-ring-test', signed], { stdio: 'ignore' });
    old = readFileSync(signed);
  }
  assert.ok(!old.equals(built));
  const place = (data: Buffer) => placeRelay({ binDir: w.binDir, data, version: null, before: relayAt(w.target) });
  return { ...w, built, old, place };
}

test('real relay: the real checks, an installation on an empty path, and a chat at once', real, async () => {
  const w = realWorld();
  const version = await w.place(w.built);
  const c = chat(w.target);
  try {
    await c.ready();
    await c.end();
  } finally {
    c.kill();
  }
  assert.equal(await relayVersion(w.target), version);
  // Windows may hold the private folder a moment longer; the next start of the worker deletes it then.
  assert.ok(w.now()!.equals(w.built));
});

test('real relay: a replacement while a chat runs: the chat goes on, and the path starts chats all the time', real, async () => {
  const w = realWorld();
  await w.place(w.old);
  const open = chat(w.target);
  try {
    await open.ready();
    const problem = await w.place(w.built).then(() => 'none', (e) => e.problem);
    console.log(`a replacement while the relay runs: ${problem === 'none' ? 'done' : problem}`);
    assert.ok(WINDOWS ? ['none', 'in-use'].includes(problem) : problem === 'none', problem);
    assert.ok(w.now()!.equals(problem === 'in-use' ? w.old : w.built));
    // A new chat starts through the path, whatever the system did.
    const next = chat(w.target);
    try {
      await next.ready();
      await next.end();
    } finally {
      next.kill();
    }
    await open.end();
  } finally {
    open.kill();
  }
  // Without a chat the replacement works. Windows can need a moment to release the file.
  let last: unknown = null;
  for (let i = 0; i < 50; i++) {
    last = await w.place(w.built).then(() => null, (e) => e);
    if (last === null) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(last, null);
  assert.ok(w.now()!.equals(w.built));
  const end = chat(w.target);
  try {
    await end.ready();
    await end.end();
  } finally {
    end.kill();
  }
});

test('real relay: starts again and again while it is replaced; no start fails', real, async () => {
  const w = realWorld();
  await w.place(w.old);
  let on = true;
  let starts = 0;
  const failed: string[] = [];
  const version = await relayVersion(w.target);
  const starting = (async () => {
    while (on) {
      const v = await relayVersion(w.target, 10_000);
      starts++;
      if (v !== version) failed.push(String(v));
    }
  })();
  let done = 0;
  const other: Record<string, number> = {};
  try {
    for (let i = 0; i < 20; i++) {
      await w.place(i % 2 ? w.old : w.built).then(() => done++, (e) => (other[e.problem] = (other[e.problem] ?? 0) + 1));
    }
  } finally {
    on = false;
    await starting;
  }
  console.log(`${starts} starts, ${done} of 20 replacements, refused: ${JSON.stringify(other)}`);
  assert.deepEqual([failed, Object.keys(other).filter((k) => k !== 'in-use')], [[], []]);
  assert.ok(starts > 5);
});

test('stages: only folders of workers that ended are deleted', () => {
  const w = world();
  const make = (name: string) => mkdirSync(join(w.binDir, name), { recursive: true });
  const ended = 999_999_999;
  for (const n of [`.install-${process.pid}-a`, `.install-${process.ppid}-b`, `.install-${ended}-c`, '.install-x', 'saved', 'solomons-ring-relay.1.old']) make(n);
  cleanStages(w.binDir);
  assert.deepEqual(readdirSync(w.binDir).sort(), [`.install-${process.pid}-a`, `.install-${process.ppid}-b`, '.install-x', 'saved', 'solomons-ring-relay.1.old'].sort());
  cleanStages(join(w.root, 'none'));
});

// ---------------------------------------------------------------------------------------------
// What the worker does in each case
// ---------------------------------------------------------------------------------------------

function kept(more: Partial<KeeperOptions> = {}, before?: Buffer) {
  const w = world();
  if (before) w.put(before);
  const pinFile = join(w.root, 'release.json');
  const name = `solomons-ring-relay-${PLATFORM}${WINDOWS ? '.exe' : ''}`;
  writeFileSync(pinFile, JSON.stringify({ version: '2.0.0', files: { [PLATFORM]: { name, size: NEW.length, sha256: sha256Of(NEW) } }, earlier: [{ version: '1.0.0', platform: PLATFORM, sha256: sha256Of(OLD) }] }));
  const log: string[] = [];
  const count = { downloads: 0, replaced: 0 };
  const keeper = new RelayKeeper({
    binDir: w.binDir,
    pinFile,
    localExe: join(w.root, 'dist-local', RELAY_EXE),
    platform: PLATFORM,
    log: (m) => log.push(m),
    onReplaced: () => count.replaced++,
    download: async () => (count.downloads++, NEW),
    io: w.io,
    probe: async () => (relayAt(w.target) as any).sha256 === sha256Of(OLD) ? '1.0.0' : '2.0.0',
    ...more,
  });
  const press = async (replace?: string) => {
    keeper.install(replace);
    await keeper.idle();
    return keeper.view();
  };
  return { ...w, keeper, count, log, press, pinFile };
}

test('keeper: a start never downloads, and never changes the file at the path', async () => {
  for (const [before, install, version, trusted] of [[undefined, 'missing', null, false], [NEW, 'current', '2.0.0', true], [OLD, 'older', '1.0.0', true], [OTHER, 'unknown', null, false]] as const) {
    const k = kept({}, before);
    k.keeper.start();
    await k.keeper.idle();
    const v = k.keeper.view();
    assert.deepEqual([v.install, v.version, v.offered, v.size, v.working, v.problem, k.keeper.trusted()], [install, version, '2.0.0', NEW.length, null, null, trusted]);
    assert.deepEqual([k.count.downloads, k.now()], [0, before ?? null], install);
  }
});

test('keeper: the button, in each case', async () => {
  const missing = kept();
  assert.equal((await missing.press()).install, 'current');
  assert.deepEqual([missing.count, missing.now()], [{ downloads: 1, replaced: 0 }, NEW]);
  // Again: nothing to do.
  await missing.press();
  assert.equal(missing.count.downloads, 1);

  const older = kept({}, OLD);
  assert.equal((await older.press()).install, 'current');
  // Open chats keep the old relay: the user hears about it.
  assert.deepEqual([older.count, existsSync(join(older.binDir, 'saved'))], [{ downloads: 1, replaced: 1 }, false]);

  // An unknown file: only after the user saw that, and with a copy of it.
  const unknown = kept({}, OTHER);
  assert.deepEqual([(await unknown.press()).problem, unknown.count.downloads, unknown.now()], ['changed', 0, OTHER]);
  const other = unknown.keeper.view().file!;
  // Another file than the one that the panel showed: no.
  assert.deepEqual([(await unknown.press(sha256Of(OLD))).problem, unknown.now()], ['changed', OTHER]);
  const v = await unknown.press(other);
  assert.deepEqual([v.install, v.problem, unknown.now()], ['current', null, NEW]);
  const [saved] = readdirSync(join(unknown.binDir, 'saved'));
  assert.ok(readFileSync(join(unknown.binDir, 'saved', saved)).equals(OTHER));
});

test('keeper: a failed download shows why, keeps the old relay, and can be tried again', async () => {
  let fail: RelayError | null = new RelayError('offline');
  const k = kept({ download: async () => { if (fail) throw fail; return NEW; } }, OLD);
  let v = await k.press();
  assert.deepEqual([v.install, v.problem, v.working, k.now(), k.keeper.trusted()], ['older', 'offline', null, OLD, true]);
  fail = null;
  v = await k.press();
  assert.deepEqual([v.install, v.problem], ['current', null]);
  // A program for another system, although the checksum of the pin fits.
  const text = Buffer.from('no program');
  const wrong = kept({ download: async () => text });
  assert.deepEqual([(await wrong.press()).problem, wrong.now()], ['wrong-file', null]);
});

test('keeper: one download at a time; the end of the worker stops it', async () => {
  let starts = 0;
  const k = kept({
    download: (_f, o) =>
      new Promise((_r, no) => {
        starts++;
        o!.onProgress!(50, 300);
        o!.signal!.addEventListener('abort', () => no(new RelayError('cancelled')));
      }),
  });
  for (let i = 0; i < 3; i++) k.keeper.install();
  assert.deepEqual([starts, k.keeper.view().working], [1, { done: 50, total: NEW.length }]);
  const ended = k.keeper.idle();
  k.keeper.dispose();
  await ended;
  assert.deepEqual([k.keeper.view().problem, k.now(), k.stages()], ['cancelled', null, []]);
});

test('keeper: macOS gives the right to run back to a known relay, never to an unknown file', { skip: WINDOWS }, async () => {
  for (const [data, mode] of [[NEW, 0o755], [OLD, 0o755], [OTHER, 0o644]] as const) {
    const k = kept({}, data);
    chmodSync(k.target, 0o644);
    k.keeper.start();
    await k.keeper.idle();
    assert.equal(statSync(k.target).mode & 0o777, mode);
  }
});

test('keeper: a broken pin, a system without a relay, a link', async () => {
  const broken = kept();
  writeFileSync(broken.pinFile, '{');
  const k = new RelayKeeper({ binDir: broken.binDir, pinFile: broken.pinFile, localExe: join(broken.root, 'no'), platform: PLATFORM, log: () => {}, onReplaced() {} });
  assert.deepEqual([k.view().install, k.view().problem], ['unsupported', 'bad-pin']);
  k.install();
  assert.equal(k.view().working, null);
  const intel = kept({ platform: 'darwin-x64' });
  intel.keeper.install();
  assert.deepEqual([intel.keeper.view().install, intel.count.downloads], ['unsupported', 0]);
  const folder = kept();
  mkdirSync(folder.target, { recursive: true });
  assert.equal(folder.keeper.view().install, 'link');
  assert.deepEqual([(await folder.press('x')).problem, folder.count.downloads], ['link', 0]);
  // A very large file is no relay: it is not read, so the panel answers at once.
  const large = kept({}, OTHER);
  truncateSync(large.target, 3 * 1024 ** 3);
  const t = Date.now();
  assert.equal(large.keeper.view().install, 'link');
  assert.ok(Date.now() - t < 500);
});

test('keeper: a relay that was built on this PC takes the path at the start, without a download', { skip: WINDOWS }, async () => {
  const k = kept({ io: { accept: async () => {}, version: async () => '2.1.0' }, probe: async () => '2.1.0' }, OLD);
  const local = join(k.root, 'dist-local');
  mkdirSync(local);
  writeFileSync(join(local, RELAY_EXE), '#!/bin/sh\necho 2.1.0\n', { mode: 0o755 });
  k.keeper.start();
  await k.keeper.idle();
  const v = k.keeper.view();
  assert.deepEqual([v.install, v.version, v.problem, k.count, k.keeper.trusted()], ['current', '2.1.0', null, { downloads: 0, replaced: 1 }, true]);
  // The button does not put the published one over it.
  k.keeper.install('x');
  assert.equal(k.keeper.view().working, null);
  // An unknown file is kept before the relay of this PC replaces it.
  const over = kept({ localExe: join(local, RELAY_EXE), io: { accept: async () => {}, version: async () => '2.1.0' }, probe: async () => '2.1.0' }, OTHER);
  over.keeper.start();
  await over.keeper.idle();
  assert.equal(readdirSync(join(over.binDir, 'saved')).length, 1);
});

test('keeper: a broken relay of this PC is not started from its folder, and the published one stays available', { skip: WINDOWS }, async () => {
  const k = kept({ io: { accept: async () => {}, version: async () => null } }, NEW);
  const local = join(k.root, 'dist-local');
  mkdirSync(local);
  const ran = join(k.root, 'ran');
  writeFileSync(join(local, RELAY_EXE), `#!/bin/sh\necho "$0" >> ${ran}\n`, { mode: 0o755 });
  k.keeper.start();
  await k.keeper.idle();
  const v = k.keeper.view();
  assert.deepEqual([v.install, v.version, v.problem, existsSync(ran), k.now()], ['current', '2.0.0', 'blocked', false, NEW]);
  // A link is not followed.
  const l = kept({}, OLD);
  mkdirSync(join(l.root, 'dist-local'));
  symlinkSync(join(local, RELAY_EXE), join(l.root, 'dist-local', RELAY_EXE));
  l.keeper.start();
  await l.keeper.idle();
  assert.deepEqual([l.keeper.view().install, existsSync(ran)], ['older', false]);
});

test('keeper: a relay with the right checksum that does not start is not offered to Orca', async () => {
  let runs: string | null = null;
  let probes = 0;
  const k = kept({ probe: async () => (probes++, runs) }, NEW);
  k.keeper.start();
  await k.keeper.idle();
  assert.deepEqual([k.keeper.view().install, k.keeper.view().version, await k.keeper.ready(), k.keeper.trusted()], ['blocked', '2.0.0', false, true]);
  // The panel asks every 5 s: that does not start it each time.
  for (let i = 0; i < 20; i++) k.keeper.view();
  assert.equal(probes, 1);
  // The button tries it again, without a download.
  await k.press();
  assert.deepEqual([k.keeper.view().install, probes, k.count.downloads], ['blocked', 2, 0]);
  runs = '2.0.0';
  await k.press();
  assert.deepEqual([k.keeper.view().install, await k.keeper.ready(), probes], ['current', true, 3]);
  // It names another version: not ready either.
  const wrong = kept({ probe: async () => '9.9.9' }, NEW);
  assert.equal(await wrong.keeper.ready(), false);
  // Nothing there, or an unknown file: not ready, and nothing was started.
  for (const before of [undefined, OTHER]) {
    let started = 0;
    const none = kept({ probe: async () => (started++, '2.0.0') }, before);
    assert.deepEqual([await none.keeper.ready(), started], [false, 0]);
  }
});

test('keeper: a relay that loses its right to run is noticed while the worker runs', { skip: WINDOWS }, async () => {
  const k = kept({ probe: async (exe) => (statSync(exe).mode & 0o100 && !broken ? '2.0.0' : null) }, NEW);
  let broken = false;
  assert.equal(await k.keeper.ready(), true);
  chmodSync(k.target, 0o644);
  // The worker gives the right back.
  assert.deepEqual([await k.keeper.ready(), statSync(k.target).mode & 0o777], [true, 0o755]);
  broken = true;
  chmodSync(k.target, 0o700);
  k.keeper.view();
  await k.keeper.idle();
  assert.equal(k.keeper.view().install, 'blocked');
});

test('keeper: the copy of a replaced file is complete, also when a broken one lies there', async () => {
  const k = kept({}, OTHER);
  const saved = join(k.binDir, 'saved');
  mkdirSync(saved);
  writeFileSync(join(saved, `${sha256Of(OTHER).slice(0, 16)}-${RELAY_EXE}`), OTHER.subarray(0, 10));
  await k.press(sha256Of(OTHER));
  assert.ok(k.now()!.equals(NEW));
  assert.deepEqual(readdirSync(saved).map((n) => readFileSync(join(saved, n)).equals(OTHER)).sort(), [false, true]);
  // No copy, no replacement.
  const no = kept({}, OTHER);
  writeFileSync(join(no.binDir, 'saved'), 'a file in the place of the folder');
  const v = await no.press(sha256Of(OTHER));
  assert.ok(v.problem !== null && no.now()!.equals(OTHER));
});

test('keeper: a file that takes the path while the first one starts has to start itself', async () => {
  // OLD is there and starts slowly; meanwhile NEW, also known, takes the path. Only OLD starts.
  let answer = () => {};
  const first = new Promise<void>((r) => (answer = r));
  let probes = 0;
  const k = kept({ probe: async () => (probes++ === 0 ? (await first, '1.0.0') : null) }, OLD);
  k.keeper.start();
  assert.deepEqual([k.keeper.view().install, k.keeper.view().checking], ['older', true]);
  const ready = k.keeper.ready();
  rmSync(k.target);
  k.put(NEW);
  answer();
  assert.equal(await ready, false);
  assert.deepEqual([k.keeper.view().install, k.keeper.view().checking, probes], ['blocked', false, 2]);
});

test('keeper: the copy of a replaced relay runs when the user puts it back', { skip: WINDOWS }, async () => {
  const k = kept({}, OTHER);
  const saved = join(k.binDir, 'saved');
  await k.press(sha256Of(OTHER));
  const [name] = readdirSync(saved);
  assert.equal(statSync(join(saved, name)).mode & 0o777, 0o755);
  // The same file again: the copy that is there gets its rights back.
  chmodSync(join(saved, name), 0o600);
  k.put(OTHER);
  await k.press(sha256Of(OTHER));
  assert.deepEqual([readdirSync(saved), statSync(join(saved, name)).mode & 0o777], [[name], 0o755]);
});

test('keeper: a relay of this PC that is blocked later is tried again with the button; a very large one is not read', { skip: WINDOWS }, async () => {
  let runs = true;
  const k = kept({ io: { accept: async () => {}, version: async () => '2.1.0' }, probe: async () => (runs ? '2.1.0' : null) }, OLD);
  const local = join(k.root, 'dist-local', RELAY_EXE);
  mkdirSync(join(k.root, 'dist-local'));
  writeFileSync(local, 'a build of this PC');
  k.keeper.start();
  await k.keeper.idle();
  assert.equal(await k.keeper.ready(), true);
  runs = false;
  chmodSync(k.target, 0o700);
  assert.equal(await k.keeper.ready(), false);
  assert.equal(k.keeper.view().install, 'blocked');
  runs = true;
  await k.press();
  assert.deepEqual([k.keeper.view().install, k.count.downloads], ['current', 0]);
  const large = kept({}, NEW);
  mkdirSync(join(large.root, 'dist-local'));
  writeFileSync(join(large.root, 'dist-local', RELAY_EXE), '');
  truncateSync(join(large.root, 'dist-local', RELAY_EXE), 3 * 1024 ** 3);
  large.keeper.start();
  await large.keeper.idle();
  assert.deepEqual([large.keeper.view().install, large.keeper.view().problem], ['current', 'wrong-file']);
});
