// Plugin 0.7.0: the state of the panel's check tab (`panel/check-view.ts`): which answers of the
// worker still count after a clear, a newer question, a closed panel or a failed poll.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CheckFollower, EMPTY_VIEW, type CheckView } from '../panel/check-view.ts';
import type { CheckGroup, CheckStatus, PanelState } from '../protocol.ts';

const group = (key: string): CheckGroup => ({ key, ids: [key, `${key}0`], session: 's', folder: 'proj', at: 1, oldest: 1, pieces: 1, shown: 1, first: `text of ${key}` });
const tick = () => new Promise((r) => setTimeout(r, 0));

interface Question {
  name: string;
  input: unknown;
  answer(value: unknown): Promise<void>;
  fail(): Promise<void>;
}

/** A panel whose questions the test answers by hand, in any order. */
function panel(start: Partial<CheckView> = {}) {
  let view: CheckView = { ...EMPTY_VIEW, ...start };
  const open: Question[] = [];
  const asked: string[] = [];
  const s = { tab: 'status', refreshes: 0, sleeps: 0, now: 1_000_000, wake: [] as Array<() => void> };
  const check = new CheckFollower({
    ask: (name, input) =>
      new Promise<never>((resolve, reject) => {
        asked.push(name);
        const q: Question = {
          name,
          input,
          answer: (value) => (open.splice(open.indexOf(q), 1), resolve(value as never), tick()),
          fail: () => (open.splice(open.indexOf(q), 1), reject(new Error('worker gone')), tick()),
        };
        open.push(q);
      }),
    get: () => view,
    set: (v) => (view = v),
    tabOpen: () => s.tab === 'check',
    openTab: () => (s.tab = 'check'),
    refresh: () => s.refreshes++,
    sleep: () => new Promise((r) => (s.sleeps++, s.wake.push(r))),
    now: () => s.now,
  });
  const controller = new AbortController();
  check.mount(controller.signal);
  return {
    check,
    s,
    asked,
    controller,
    view: () => view,
    /** The oldest question of this name that has no answer yet. */
    question: (name: string) => {
      const q = open.find((x) => x.name === name);
      assert.ok(q, `no open question ${name}`);
      return q;
    },
    count: (name: string) => open.filter((x) => x.name === name).length,
    /** The 2 seconds between two polls are over. */
    next: async () => {
      s.wake.splice(0).forEach((w) => w());
      await tick();
    },
  };
}

const brief = (over: Partial<PanelState['check']> = {}): PanelState['check'] => ({ id: null, state: 'none', clears: 0, askedAt: null, ...over });
const running: CheckStatus = { id: 'c1', state: 'running' };
const done: CheckStatus = { id: 'c1', state: 'done', result: { checked: 1, omitted: 0, notShown: 0, dropped: 0, findings: [], ms: 1 } };

test('view: the list keeps the choice while it exists; opening the tab chooses the newest and sends nothing', async () => {
  const p = panel();
  void p.check.load();
  await p.question('sr.check.groups').answer({ groups: [group('b'), group('a')], clears: 0 });
  assert.equal(p.view().choice, 'b');
  p.check.choose('a');
  void p.check.load();
  await p.question('sr.check.groups').answer({ groups: [group('c'), group('b'), group('a')], clears: 0 });
  assert.equal(p.view().choice, 'a');
  p.check.open();
  assert.equal(p.s.tab, 'check');
  await p.question('sr.check.groups').answer({ groups: [group('c'), group('a')], clears: 0 });
  assert.equal(p.view().choice, 'c');
  assert.ok(!p.asked.includes('sr.check.start'));
  // An error of the core and a worker that is gone.
  void p.check.load();
  await p.question('sr.check.groups').answer({ groups: [], error: 'no-core', clears: 0 });
  assert.deepEqual([p.view().groupsError, p.view().choice], ['no-core', null]);
  void p.check.load();
  await p.question('sr.check.groups').fail();
  assert.equal(p.view().groupsError, 'worker gone');
});

test('view: a list that was asked before a clear never brings the old texts back', async () => {
  const p = panel({ groups: [group('old')], choice: 'old', status: done });
  p.s.tab = 'check';
  void p.check.load();
  const late = p.question('sr.check.groups');
  // The panel hears of the clear first: the texts and the result leave at once.
  p.check.sync(brief({ clears: 1 }));
  assert.deepEqual(p.view(), EMPTY_VIEW);
  await late.answer({ groups: [group('old')], clears: 0 });
  assert.equal(p.view().groups, null);
  await p.question('sr.check.groups').answer({ groups: [group('new')], clears: 1 });
  assert.equal(p.view().choice, 'new');
  // The other order: the list comes with a count that the panel does not know. It asks for the state.
  void p.check.load();
  await p.question('sr.check.groups').answer({ groups: [group('x')], clears: 2 });
  assert.deepEqual([p.view().groups![0].key, p.s.refreshes], ['new', 1]);
  // The person clears in this panel: nothing waits for the next state, and a late result is dropped.
  p.check.sync(brief({ clears: 1, id: 'c1', state: 'running' }));
  const poll = p.question('sr.check.status');
  p.check.drop();
  await poll.answer(done);
  assert.deepEqual(p.view(), EMPTY_VIEW);
});

test('view: an older poll never replaces the answer of a start, and the check is still followed', async () => {
  const p = panel({ groups: [group('a')], choice: 'a' });
  p.check.sync(brief({ id: 'c0', state: 'done' }));
  const old = p.question('sr.check.status');
  const start = p.check.start();
  const q = p.question('sr.check.start');
  assert.deepEqual(q.input, { ids: ['a', 'a0'] });
  await q.answer(running);
  assert.equal(await start, undefined);
  // The poll from before says "done" about the job before: it does not count and does not end the loop.
  await old.answer({ id: 'c0', state: 'done' });
  assert.deepEqual([p.view().status, p.count('sr.check.status')], [running, 0]);
  await p.next();
  await p.question('sr.check.status').answer(done);
  assert.equal(p.view().status.state, 'done');
  await p.next();
  assert.equal(p.count('sr.check.status'), 0);
});

test('view: a refused start names its reason', async () => {
  const p = panel({ groups: [group('a')], choice: 'a' });
  const start = p.check.start();
  await p.question('sr.check.start').answer({ state: 'none', refused: 'maintenance' });
  assert.equal(await start, 'maintenance');
  assert.equal(await panel().check.start(), undefined);
});

test('view: one loop follows a check, recovers after a failed poll, and ends with the panel', async () => {
  const p = panel();
  p.check.sync(brief({ id: 'c1', state: 'running' }));
  p.check.sync(brief({ id: 'c1', state: 'running' }));
  assert.equal(p.count('sr.check.status'), 1);
  await p.question('sr.check.status').fail();
  assert.equal(p.view().status.state, 'none');
  p.check.sync(brief({ id: 'c1', state: 'running' }));
  await p.question('sr.check.status').answer(running);
  await p.next();
  // Closed while a poll runs: its answer does not count, and no further one follows.
  const late = p.question('sr.check.status');
  p.controller.abort();
  await late.answer(done);
  await p.next();
  assert.deepEqual([p.view().status, p.count('sr.check.status')], [running, 0]);
  p.check.sync(brief({ id: 'c1', state: 'running' }));
  assert.equal(p.count('sr.check.status'), 0);
});

test('view: a panel that opens again is not touched by the answers of the one before', async () => {
  const p = panel();
  p.check.sync(brief({ id: 'c1', state: 'running' }));
  const poll = p.question('sr.check.status');
  void p.check.load();
  const list = p.question('sr.check.groups');
  p.controller.abort();
  p.check.mount(new AbortController().signal);
  p.check.sync(brief({ id: 'c2', state: 'running' }));
  await poll.answer(done);
  await list.answer({ groups: [group('old')], clears: 0 });
  assert.deepEqual([p.view().status.state, p.view().groups], ['none', null]);
  // Only the loop of the new panel goes on.
  await p.question('sr.check.status').answer({ id: 'c2', state: 'running' });
  assert.equal(p.view().status.id, 'c2');
  await p.next();
  assert.equal(p.count('sr.check.status'), 1);
});

test('view: the command opens the tab once, and only while it is recent', async () => {
  const p = panel();
  p.check.sync(brief({ askedAt: p.s.now - 1000 }));
  assert.equal(p.s.tab, 'check');
  // The worker forgets the request, so that a panel that opens later does not repeat it.
  assert.deepEqual(p.question('sr.check.seen').input, { at: p.s.now - 1000 });
  p.s.tab = 'status';
  p.check.sync(brief({ askedAt: p.s.now - 1000 }));
  assert.equal(p.s.tab, 'status');
  const old = panel();
  old.check.sync(brief({ askedAt: old.s.now - 61_000 }));
  assert.deepEqual([old.s.tab, old.count('sr.check.seen')], ['status', 1]);
});

test('view: "Stop" names the job that the person sees', async () => {
  const p = panel({ status: running });
  void p.check.cancel();
  const q = p.question('sr.check.cancel');
  assert.deepEqual(q.input, { id: 'c1' });
  await q.answer({ id: 'c1', state: 'cancelled' });
  assert.equal(p.view().status.state, 'cancelled');
  // Nothing to stop: no request without an id.
  const none = panel();
  await none.check.cancel();
  assert.deepEqual(none.asked, []);
});
