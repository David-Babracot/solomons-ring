// Plugin 0.7.0: the process of the translation check (`runCheck`). A small Node script stands in for
// Claude Code, so the tests use real pipes, real kills and real folders, but no network and no plan.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CheckJobs, type RecentRecord } from '../check-job.ts';
import { findClaudeLaunch, runCheck, type CheckRunInput } from '../claude-check.ts';

const work = mkdtempSync(join(tmpdir(), 'sr-claude-run-'));
const SCRIPT = join(work, 'fake-claude.cjs');
writeFileSync(
  SCRIPT,
  `const { writeFileSync } = require('node:fs');
const mode = process.argv[2];
const answer = (extra) => JSON.stringify({ subtype: 'success', is_error: false, structured_output: { findings: [], cwd: process.cwd(), ...extra }, usage: { input_tokens: 1, output_tokens: 2 }, result: 'mail@example.com' });
let prompt = '';
process.stdin.setEncoding('utf8').on('data', (d) => (prompt += d)).on('end', async () => {
  if (process.env.FAKE_OUT) writeFileSync(process.env.FAKE_OUT, JSON.stringify({ pid: process.pid, cwd: process.cwd(), prompt }));
  if (mode === 'ok') process.stdout.write(answer({ prompt }));
  if (mode === 'exit-with-answer') process.stdout.write(answer({}), () => process.exit(3));
  if (mode === 'exit-with-text') process.stdout.write('an error with private text', () => process.exit(3));
  if (mode === 'text') process.stdout.write('not json');
  if (mode === 'hang') setInterval(() => {}, 1000);
  if (mode === 'split') {
    // One byte after the other: every character of several bytes is split between chunks.
    for (const b of Buffer.from(answer({ text: '読者😀' }))) {
      process.stdout.write(Buffer.from([b]));
      if (b > 127) await new Promise((r) => setTimeout(r, 3));
    }
  }
  if (mode === 'large') process.stdout.write(answer({ text: '訳'.repeat(400_000) }));
  if (mode === 'below-limit') process.stdout.write(answer({ text: '訳'.repeat(300_000) }));
});
`,
);

let n = 0;
/** What the stand-in noted about itself: its process id, its folder, the prompt it got. */
const note = () => join(work, `note-${++n}.json`);
const noted = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as { pid: number; cwd: string; prompt: string };
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok(), 'waited too long');
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const input = (mode: string, over: Partial<CheckRunInput> = {}): CheckRunInput => ({
  launch: { program: process.execPath, prefix: [SCRIPT, mode], kind: 'shim' },
  model: 'sonnet',
  system: 'S',
  prompt: 'プロンプト',
  schema: { type: 'object' },
  timeoutMs: 20_000,
  env: process.env,
  ...over,
});

test('run: the prompt arrives, only parsed fields come back, and the folder is removed', async () => {
  const r = await runCheck(input('ok'));
  assert.equal(r.ok, true);
  const s = r.structured as { prompt: string; cwd: string };
  assert.equal(s.prompt, 'プロンプト');
  assert.match(s.cwd, /solomons-ring-check-/);
  assert.equal(existsSync(s.cwd), false);
  assert.deepEqual(r.usage, { input: 1, output: 2, cacheWrite: 0, cacheRead: 0 });
  assert.ok(!JSON.stringify(r).includes('example.com'));
});

test('run: a character that is split between two chunks stays whole', async () => {
  const r = await runCheck(input('split'));
  assert.equal((r.structured as { text: string }).text, '読者😀');
});

test('run: the output limit counts bytes, not characters', async () => {
  // 400,000 characters are 1.2 MB, 300,000 are 0.9 MB.
  const large = await runCheck(input('large'));
  assert.deepEqual([large.ok, large.reason, large.structured], [false, 'answer-too-large', undefined]);
  assert.equal((await runCheck(input('below-limit'))).ok, true);
});

test('run: failures have fixed reasons, never text of the program', async () => {
  const cases: Array<[string, string]> = [
    ['exit-with-answer', 'claude-exit'],
    ['exit-with-text', 'claude-exit'],
    ['text', 'answer-not-json'],
  ];
  for (const [mode, reason] of cases) {
    const r = await runCheck(input(mode));
    assert.deepEqual([r.ok, r.reason, r.structured], [false, reason, undefined], mode);
    assert.ok(!JSON.stringify(r).includes('private'));
  }
  // A program that does not exist (an event), and a start that throws at once.
  assert.equal((await runCheck(input('ok', { launch: { program: join(work, 'nothing.exe'), prefix: [], kind: 'exe' } }))).reason, 'start-failed');
  let cwd = '';
  const throws = ((_p: string, _a: string[], o: { cwd: string }) => {
    cwd = o.cwd;
    assert.ok(existsSync(cwd));
    throw new Error('EINVAL');
  }) as unknown as typeof spawn;
  assert.equal((await runCheck(input('ok'), throws)).reason, 'start-failed');
  // Tokens are reported only for a run that started (plugin 0.9.0).
  assert.equal((await runCheck(input('ok'), throws)).started, false);
  assert.equal((await runCheck(input('ok', { signal: AbortSignal.abort() }))).started, false);
  assert.equal((await runCheck(input('ok'))).started, true);
  assert.equal(existsSync(cwd), false);
});

test('run: a timeout and a cancel end the program first, then remove its folder', async () => {
  const a = note();
  const timeout = await runCheck(input('hang', { timeoutMs: 1500, env: { ...process.env, FAKE_OUT: a } }));
  assert.equal(timeout.reason, 'timeout');
  assert.deepEqual([alive(noted(a).pid), existsSync(noted(a).cwd)], [false, false]);

  const b = note();
  const controller = new AbortController();
  const run = runCheck(input('hang', { signal: controller.signal, env: { ...process.env, FAKE_OUT: b } }));
  await until(() => existsSync(b) && readFileSync(b, 'utf8').endsWith('}'));
  controller.abort();
  assert.equal((await run).reason, 'cancelled');
  assert.deepEqual([alive(noted(b).pid), existsSync(noted(b).cwd)], [false, false]);
});

test('run: a check that is cancelled before the start starts nothing', async () => {
  let starts = 0;
  const counting = ((...args: Parameters<typeof spawn>) => (starts++, spawn(...args))) as unknown as typeof spawn;
  const r = await runCheck(input('ok', { signal: AbortSignal.abort() }), counting);
  assert.deepEqual([r.ok, r.reason, starts], [false, 'cancelled', 0]);
  // The search for Claude ends too.
  assert.deepEqual(await findClaudeLaunch(process.execPath, AbortSignal.abort()), { ok: false, reason: 'cancelled' });
  const controller = new AbortController();
  const search = findClaudeLaunch(process.execPath, controller.signal);
  controller.abort();
  assert.deepEqual(await search, { ok: false, reason: 'cancelled' });
});

/** A program that ignores every kill; the test decides when it ends. */
function stubborn() {
  const s = { kills: 0, unrefs: 0, destroyed: 0, cwd: '', child: undefined as (EventEmitter & { pid: number; exitCode: number | null; signalCode: string | null }) | undefined };
  const start = ((_p: string, _a: string[], o: { cwd: string }) => {
    s.cwd = o.cwd;
    const pipe = () => Object.assign(new EventEmitter(), { destroy: () => s.destroyed++, end() {} });
    s.child = Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null, stdin: pipe(), stdout: pipe(), stderr: pipe(), kill: () => (s.kills++, false), unref: () => s.unrefs++ });
    return s.child;
  }) as unknown as typeof spawn;
  return { s, start };
}

test('run: a program that does not end gives an answer after the grace time, and `ended` waits for its real end', async () => {
  const { s, start } = stubborn();
  const r = await runCheck(input('ok', { timeoutMs: 30, graceMs: 50 }), start);
  assert.deepEqual([r.ok, r.reason, s.unrefs, s.destroyed], [false, 'timeout', 1, 3]);
  assert.ok(r.ms >= 70, `${r.ms} ms`);
  let over = false;
  const ended = r.ended!.then(() => (over = true));
  // The attempts to end it go on; its folder stays while it may use it.
  const before = s.kills;
  await until(() => s.kills >= before + 2);
  assert.deepEqual([over, existsSync(s.cwd)], [false, true]);
  s.child!.emit('exit', null, 'SIGTERM');
  s.child!.emit('close', null, 'SIGTERM');
  await ended;
  const last = s.kills;
  await new Promise((r2) => setTimeout(r2, 120));
  assert.deepEqual([existsSync(s.cwd), s.kills], [false, last]);
});

test('run: the order of abort, error, exit and close does not matter', async () => {
  // Ended, but another program holds its pipes: no `close`, and nothing to wait for after the grace time.
  const held = stubborn();
  const a = runCheck(input('ok', { timeoutMs: 20, graceMs: 40 }), held.start);
  await until(() => held.s.kills === 1);
  held.s.child!.signalCode = 'SIGTERM';
  held.s.child!.emit('exit', null, 'SIGTERM');
  const ra = await a;
  assert.deepEqual([ra.reason, ra.ended, existsSync(held.s.cwd)], ['timeout', undefined, false]);
  // The kill itself fails with an event, then the program ends: the first reason stays.
  const failing = stubborn();
  const controller = new AbortController();
  const b = runCheck(input('ok', { signal: controller.signal, graceMs: 5000 }), failing.start);
  await until(() => failing.s.child !== undefined);
  controller.abort();
  failing.s.child!.emit('error', new Error('kill EPERM'));
  failing.s.child!.emit('close', 0, null);
  const rb = await b;
  assert.deepEqual([rb.reason, rb.ended, existsSync(failing.s.cwd)], ['cancelled', undefined, false]);
  // An error event after the end stops nothing again.
  const done = stubborn();
  const e = runCheck(input('ok', { graceMs: 20 }), done.start);
  await until(() => done.s.child !== undefined);
  done.s.child!.emit('close', 1, null);
  assert.equal((await e).reason, 'claude-exit');
  done.s.child!.emit('error', new Error('late'));
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual([done.s.kills, done.s.destroyed], [0, 0]);
  // An abort after the end changes nothing.
  const late = new AbortController();
  const c = await runCheck(input('ok', { signal: late.signal }));
  late.abort();
  assert.equal(c.ok, true);
});

const record: RecentRecord = {
  id: 'aa',
  at: 1,
  session: 's',
  folder: 'proj',
  status: 'ok',
  pieces: [{ id: 'p1', src: 'The reader opens.', before: '', form: 'polite', role: 'prose', out: '読者が開きます。', status: 'translated' }],
};

test('job with a real process: cancel during the search starts no program; the slot is free only when the program has ended', async () => {
  let starts = 0;
  const counting = ((...args: Parameters<typeof spawn>) => (starts++, spawn(...args))) as unknown as typeof spawn;
  let searched: (() => void) | undefined;
  const file = note();
  const jobs = new CheckJobs({
    language: () => ({ name: 'Japanese', hardProblems: () => [] }),
    fetchRecord: async () => record,
    translate: async () => null,
    run: async ({ signal }) => {
      await new Promise<void>((r) => (searched = r));
      return runCheck(input('hang', { signal, env: { ...process.env, FAKE_OUT: file } }), counting);
    },
  });
  const freeAgain = async () => {
    for (let i = 0; i < 400; i++) {
      const s = jobs.start(['aa']);
      if (!s.refused) return s;
      assert.equal(s.refused, 'stopping');
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('the slot never became free');
  };
  // Cancelled while the search for Claude runs: nothing starts, also when the search ends later.
  jobs.start(['aa']);
  await until(() => searched !== undefined);
  assert.equal(jobs.cancel().state, 'cancelled');
  const search = searched!;
  searched = undefined;
  assert.equal(jobs.start(['aa']).refused, 'stopping');
  search();
  await freeAgain();
  assert.equal(starts, 0);
  // Cancelled while the program runs: the next check starts only after its end.
  await until(() => searched !== undefined);
  searched!();
  await until(() => existsSync(file) && readFileSync(file, 'utf8').endsWith('}'));
  searched = undefined;
  jobs.cancel();
  assert.equal(jobs.start(['aa']).refused, 'stopping');
  await freeAgain();
  assert.deepEqual([starts, alive(noted(file).pid), existsSync(noted(file).cwd)], [1, false, false]);
  jobs.dispose();
  await until(() => searched !== undefined || jobs.status().state === 'cancelled');
  searched?.();
});
