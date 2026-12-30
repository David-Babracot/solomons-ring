// Plugin 0.7.0: the translation check of the panel (DESIGN-translation-check.md version 3, step 1a).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPrompt, CHECK_SCHEMA, CheckJobs, findingsOf, groupRecords, suggestionText, systemPrompt, type JobDeps, type RecentRecord, type RecentSummary } from '../check-job.ts';
import { checkArgs, checkEnv, launchFrom, parseAnswer } from '../claude-check.ts';

const summary = (id: string, session: string, at: number, shown = 1, first = `first ${id}`): RecentSummary => ({ id, at, session, folder: 'proj', status: 'ok', pieces: shown, shown, first });

test('groups: blocks of one chat within 60 seconds, newest first; chats that write at the same time do not split each other', () => {
  const sec = 1000;
  const groups = groupRecords([
    // The newest block was not shown translated: the group is named by the newest shown one.
    summary('a4', 's1', 500 * sec, 0, 'english'),
    summary('a3', 's1', 490 * sec, 1, 'third'),
    summary('b2', 's2', 480 * sec, 1, 'b second'),
    summary('a2', 's1', 470 * sec, 1, 'second'),
    summary('b1', 's2', 460 * sec, 1, 'b first'),
    // Exactly 60 seconds before a2: still together. The next one is 61 seconds older.
    summary('a1', 's1', 410 * sec, 1, 'first'),
    summary('a0', 's1', 349 * sec, 1, 'turn before'),
    summary('c1', 's3', 340 * sec, 0),
  ]);
  assert.deepEqual(
    groups.map((g) => [g.ids, g.first]),
    [
      [['a4', 'a3', 'a2', 'a1'], 'third'],
      [['b2', 'b1'], 'b second'],
      [['a0'], 'turn before'],
    ],
  );
  assert.deepEqual([groups[0].key, groups[0].at, groups[0].oldest, groups[0].shown], ['a4', 500 * sec, 410 * sec, 3]);
});

const rec = (id: string, at: number, pieces: Array<Partial<RecentRecord['pieces'][number]> & { src: string }>): RecentRecord => ({
  id,
  at,
  session: 's',
  folder: 'proj',
  status: 'ok',
  pieces: pieces.map((p, i) => ({ id: `p${i + 1}`, before: '', form: 'polite', role: 'prose', out: `訳:${p.src}`, status: 'translated', ...p })),
});

test('prompt: shown pieces only, in the order of the chat, the text before only when it says something new, cut at the limits', () => {
  const records = [
    rec('new', 2, [{ src: 'Second reply.' }]),
    rec('old', 1, [
      { src: 'Heading', role: 'heading' },
      { src: 'The reader is fast.', before: 'Heading' },
      { src: 'Late piece.', status: 'late', out: 'Late piece.' },
      { src: 'Already Japanese', status: 'skipped' },
      { src: 'After a gap.', before: 'Late piece.' },
    ]),
  ];
  const p = buildPrompt(records, 'Japanese');
  assert.deepEqual(
    p.checked.map((c) => c.id),
    ['r1p1', 'r1p2', 'r1p5', 'r2p1'],
  );
  assert.equal(p.notShown, 1);
  assert.equal(p.omitted, 0);
  // The heading directly above already says "Heading"; after the late piece the text before is new.
  assert.ok(!p.prompt.includes('Text before: Heading'));
  assert.ok(p.prompt.includes('Text before: Late piece.'));
  assert.ok(p.prompt.includes('[r1p2] (prose)\nEnglish: The reader is fast.\nJapanese as shown: 訳:The reader is fast.'));
  assert.ok(!p.prompt.includes('Already Japanese'));
  // Limits: the newest pieces stay, in the order of the chat; the older ones are counted.
  const small = buildPrompt(records, 'Japanese', { english: 30, total: 10_000 });
  assert.deepEqual([small.checked.map((c) => c.id), small.omitted], [['r1p5', 'r2p1'], 2]);
  const total = buildPrompt(records, 'Japanese', { english: 10_000, total: 200 });
  assert.ok(total.chars <= 200 && total.chars === total.prompt.length, `${total.chars}`);
  assert.equal(total.checked.at(-1)!.id, 'r2p1');
  assert.ok(systemPrompt('German').includes('English into German'));
});

test('findings: only checked pieces, once each, the rest is counted; a proposal that breaks a code span gets a warning', () => {
  const checked = [
    { id: 'r1p1', src: 'Run `npm test` now.', out: '`npm test` を実行します。', role: 'prose' },
    { id: 'r1p2', src: 'The reader opens.', out: '読者が開きます。', role: 'prose' },
  ];
  const hard = (src: string, proposed: string) => ((src.match(/`[^`]+`/g) ?? []).every((c) => proposed.includes(c)) ? [] : ['code span lost']);
  const { findings: f, dropped } = findingsOf(
    {
      findings: [
        { piece: 'r1p2', problem: 'meaning', explanation: 'Reader is the app.', proposed: 'リーダーが開きます。' },
        { piece: 'r1p2', problem: 'meaning', explanation: 'Twice.', proposed: 'x' },
        { piece: 'r9p9', problem: 'meaning', explanation: 'Unknown piece.', proposed: 'x' },
        { piece: 'r1p1', problem: 'odd', explanation: 'Lost code.', proposed: 'テストを実行します。' },
        { piece: 'r1p1', explanation: 'no proposal' },
      ],
    },
    checked,
    hard,
  )!;
  assert.deepEqual(
    f.map((x) => [x.piece, x.problem, x.english, x.shown, x.proposed, x.warning]),
    [
      ['r1p2', 'meaning', 'The reader opens.', '読者が開きます。', 'リーダーが開きます。', false],
      ['r1p1', 'meaning', 'Run `npm test` now.', '`npm test` を実行します。', 'テストを実行します。', true],
    ],
  );
  assert.equal(dropped, 3);
  // Not an object, no text, and a correction that is the shown translation.
  const odd = [null, 'x', { piece: 'r1p2' }, { piece: 'r1p2', problem: 'meaning', explanation: 'e', proposed: ' 読者が開きます。 ' }];
  assert.deepEqual(findingsOf({ findings: odd }, checked, hard), { findings: [], dropped: 4 });
  assert.deepEqual(findingsOf({ findings: [] }, checked, hard), { findings: [], dropped: 0 });
  // A long list is read to its end: the valid entry behind 200 useless ones is not lost.
  const long = [...Array.from({ length: 200 }, () => ({ piece: 'r9p9' })), { piece: 'r1p2', problem: 'meaning', explanation: 'e', proposed: 'リーダーが開きます。' }];
  assert.deepEqual([findingsOf({ findings: long }, checked, hard)!.findings.length, findingsOf({ findings: long }, checked, hard)!.dropped], [1, 200]);
  assert.equal(findingsOf({ nothing: true }, checked, hard), null);
  assert.equal(findingsOf(null, checked, hard), null);
});

function deps(over: Partial<JobDeps> = {}): JobDeps & { runs: number } {
  const d = {
    runs: 0,
    language: () => ({ name: 'Japanese', hardProblems: () => [] }),
    fetchRecord: async (id: string) => (id === 'aa' ? rec('aa', 1, [{ src: 'The reader opens.' }]) : 'records-expired'),
    run: async () => {
      d.runs++;
      return { ok: true, structured: { findings: [{ piece: 'r1p1', problem: 'meaning', explanation: 'Reader is the app.', proposed: 'リーダーが開きます。' }] }, usage: { input: 1, output: 2, cacheWrite: 3, cacheRead: 4 } };
    },
    translate: async (texts: string[]) => texts.map((t) => `訳:${t}`),
    ...over,
  };
  return d;
}

const settled = async (jobs: CheckJobs) => {
  for (let i = 0; i < 50 && jobs.status().state === 'running'; i++) await new Promise((r) => setTimeout(r, 5));
  return jobs.status();
};

test('job: a check runs in the background, translates the explanations, and keeps its result', async () => {
  const d = deps();
  const jobs = new CheckJobs(d);
  assert.equal(jobs.status().state, 'none');
  const first = jobs.start(['aa']);
  assert.equal(first.state, 'running');
  // One check at a time.
  assert.equal(jobs.start(['aa']).refused, 'running');
  const s = await settled(jobs);
  assert.equal(s.state, 'done');
  assert.equal(d.runs, 1);
  assert.deepEqual([s.result!.checked, s.result!.findings[0].explanation, s.result!.findings[0].explanationTranslated, s.result!.usage!.output], [1, '訳:Reader is the app.', true, 2]);
});

test('job: explanations stay English when the translator cannot translate them', async () => {
  const jobs = new CheckJobs(deps({ translate: async () => null }));
  jobs.start(['aa']);
  const s = await settled(jobs);
  assert.deepEqual([s.result!.findings[0].explanation, s.result!.findings[0].explanationTranslated], ['Reader is the app.', false]);
});

test('job: failures have fixed reasons and never claim "no errors"', async () => {
  const cases: Array<[Partial<JobDeps>, string[], string]> = [
    [{}, [], 'nothing-selected'],
    [{}, ['../etc'], 'nothing-selected'],
    [{}, ['bb'], 'records-expired'],
    // A part of the list: never a check of the rest.
    [{}, ['aa', 'bb'], 'records-expired'],
    [{}, ['aa', '../etc'], 'nothing-selected'],
    [{}, Array.from({ length: 21 }, (_, i) => i.toString(16)), 'nothing-selected'],
    [{ fetchRecord: async () => 'no-core' }, ['aa'], 'no-core'],
    [{ fetchRecord: async () => rec('aa', 1, [{ src: 'Late.', status: 'late' }]) }, ['aa'], 'nothing-to-check'],
    [{ run: async () => ({ ok: false, reason: 'timeout' }) }, ['aa'], 'timeout'],
    [{ run: async () => ({ ok: true, structured: { wrong: 1 } }) }, ['aa'], 'answer-invalid'],
    // Findings, but none that can be shown: this is not "no difference".
    [{ run: async () => ({ ok: true, structured: { findings: [{ piece: 'r7p7', problem: 'meaning', explanation: 'e', proposed: 'x' }] } }) }, ['aa'], 'answer-invalid'],
    [{ run: async () => ({ ok: true, structured: { findings: ['text'] } }) }, ['aa'], 'answer-invalid'],
  ];
  for (const [over, ids, reason] of cases) {
    const jobs = new CheckJobs(deps(over));
    jobs.start(ids);
    const s = await settled(jobs);
    assert.deepEqual([s.state, s.reason, s.result], ['failed', reason, undefined], reason);
  }
});

test('job: cancel stops the run, a late answer does not change the state, and the result expires', async () => {
  let now = 1_000;
  let release: (() => void) | undefined;
  let aborted = false;
  const d = deps({
    now: () => now,
    run: ({ signal }) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => (aborted = true));
        release = () => resolve({ ok: true, structured: { findings: [] } });
      }),
  });
  const jobs = new CheckJobs(d);
  jobs.start(['aa']);
  for (let i = 0; i < 50 && !release; i++) await new Promise((r) => setTimeout(r, 5));
  const c = jobs.cancel();
  assert.deepEqual([c.state, c.reason, aborted], ['cancelled', 'cancelled', true]);
  release!();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(jobs.status().state, 'cancelled');
  // A late click on "Stop" names an older job and never stops a newer one.
  release = undefined;
  const second = jobs.start(['aa']);
  assert.equal(jobs.cancel(c.id).state, 'running');
  assert.equal(jobs.cancel(second.id).state, 'cancelled');
  now += 31 * 60 * 1000;
  assert.equal(jobs.status().state, 'none');
  // dispose stops a running check too.
  const jobs2 = new CheckJobs(deps({ run: ({ signal }) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ok: false, reason: 'cancelled' }))) }));
  jobs2.start(['aa']);
  await new Promise((r) => setTimeout(r, 10));
  jobs2.dispose();
  assert.equal(jobs2.status().state, 'cancelled');
});

test('claude launch: native exe, npm script with node, and refusals', () => {
  const relay = 'C:\\Users\\x\\AppData\\Local\\solomons-ring\\bin\\solomons-ring-relay.exe';
  const exists = () => true;
  assert.deepEqual(launchFrom({ found: true, kind: 'exe', program: 'C:\\Users\\x\\.local\\bin\\claude.exe' }, relay, exists, 'win32'), {
    ok: true,
    launch: { program: 'C:\\Users\\x\\.local\\bin\\claude.exe', prefix: [], kind: 'exe' },
  });
  assert.deepEqual(launchFrom({ found: true, kind: 'shim', program: 'C:\\nodejs\\node.exe', target: 'C:\\npm\\node_modules\\claude\\cli.js' }, relay, exists, 'win32'), {
    ok: true,
    launch: { program: 'C:\\nodejs\\node.exe', prefix: ['C:\\npm\\node_modules\\claude\\cli.js'], kind: 'shim' },
  });
  const refused = (answer: unknown, ex: (p: string) => boolean = exists) => (launchFrom(answer, relay, ex, 'win32') as { reason: string }).reason;
  assert.equal(refused({ found: false }), 'claude-not-found');
  assert.equal(refused(null), 'claude-not-found');
  assert.equal(refused({ found: true, program: 'claude.exe' }), 'claude-path-invalid');
  assert.equal(refused({ found: true, program: 'C:\\npm\\claude.cmd' }), 'claude-path-invalid');
  assert.equal(refused({ found: true, program: 'C:\\x\\claude.exe' }, () => false), 'claude-path-invalid');
  assert.equal(refused({ found: true, program: relay.toUpperCase() }), 'claude-is-relay');
});

test('claude run: arguments as a list with every isolation option; answer parsing; environment', () => {
  const args = checkArgs({ program: 'node.exe', prefix: ['cli.js'], kind: 'shim' }, 'sonnet', 'SYSTEM', { type: 'object' });
  assert.equal(args[0], 'cli.js');
  for (const flag of ['-p', '--strict-mcp-config', '--safe-mode', '--no-session-persistence']) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none');
  assert.equal(args[args.indexOf('--system-prompt') + 1], 'SYSTEM');
  assert.equal(args[args.indexOf('--json-schema') + 1], '{"type":"object"}');
  const ok = parseAnswer(JSON.stringify({ subtype: 'success', is_error: false, structured_output: { findings: [] }, usage: { input_tokens: 2, output_tokens: 300, cache_creation_input_tokens: 1000, cache_read_input_tokens: 600 }, result: 'mail@example.com' }));
  assert.deepEqual(ok, { ok: true, structured: { findings: [] }, usage: { input: 2, output: 300, cacheWrite: 1000, cacheRead: 600 } });
  // Only parsed fields leave: the raw text (which may hold the account e-mail) is not in the result.
  assert.ok(!JSON.stringify(ok).includes('example.com'));
  assert.equal(parseAnswer('not json').reason, 'answer-not-json');
  assert.equal(parseAnswer(JSON.stringify({ is_error: true })).reason, 'claude-error');
  assert.equal(parseAnswer(JSON.stringify({ subtype: 'error_max_turns' })).reason, 'claude-error');
  assert.equal(parseAnswer(JSON.stringify({ subtype: 'success' })).reason, 'no-structured-output');
  const env = checkEnv({ PATH: 'p', SOLOMONS_RING_DATA: 'secret', solomons_ring_owner_pid: '1', USERPROFILE: 'u', EMPTY: undefined });
  assert.deepEqual([env.PATH, env.USERPROFILE, env.SOLOMONS_RING_DATA, env.solomons_ring_owner_pid, 'EMPTY' in env], ['p', 'u', undefined, undefined, false]);
});

test('findings: the short form only when its phrases are really in the texts; the position of each finding', () => {
  const checked = [
    { id: 'r1p1', src: 'The reader opens files.', out: '読者がファイルを開きます。', role: 'prose' },
    { id: 'r1p2', src: 'Note names are kept.', out: '音名は保持されます。', role: 'prose' },
    { id: 'r1p3', src: 'Shall I push the branch?', out: 'ブランチを押しますか？', role: 'prose' },
    { id: 'r1p4', src: 'Done for today.', out: '今日は以上です。', role: 'prose' },
  ];
  const { findings: f } = findingsOf(
    {
      findings: [
        { piece: 'r1p1', problem: 'meaning', explanation: 'e', proposed: 'リーダーがファイルを開きます。', english_phrase: 'THE READER', shown_phrase: '読者', better_phrase: 'リーダー' },
        // A phrase that is not in the shown text: no short form.
        { piece: 'r1p2', problem: 'meaning', explanation: 'e', proposed: 'メモの名前は保持されます。', english_phrase: 'Note names', shown_phrase: '音の名前', better_phrase: 'メモの名前' },
        { piece: 'r1p3', problem: 'meaning', explanation: 'e', proposed: 'ブランチをプッシュしますか？', english_phrase: 'push', shown_phrase: '押します', better_phrase: 'プッシュします' },
        { piece: 'r1p4', problem: 'unclear', explanation: 'e', proposed: '本日の作業は以上です。', english_phrase: 'nothing like this', shown_phrase: '今日は', better_phrase: '本日の作業は' },
      ],
    },
    checked,
    () => [],
  )!;
  assert.deepEqual(
    f.map((x) => [x.piece, x.englishPhrase, x.shownPhrase, x.betterPhrase, x.position]),
    [
      ['r1p1', 'THE READER', '読者', 'リーダー', 'other'],
      ['r1p2', 'Note names', '', '', 'other'],
      ['r1p3', 'push', '押します', 'プッシュします', 'question'],
      ['r1p4', '', '今日は', '本日の作業は', 'last'],
    ],
  );
});

test('job: counts go to the core after each check, numbers only', async () => {
  const reports: Array<Record<string, number>> = [];
  const jobs = new CheckJobs(deps({ report: (c) => reports.push(c) }));
  jobs.start(['aa']);
  await settled(jobs);
  const clean = new CheckJobs(deps({ report: (c) => reports.push(c), run: async () => ({ ok: true, structured: { findings: [] } }) }));
  clean.start(['aa']);
  await settled(clean);
  const failed = new CheckJobs(deps({ report: (c) => reports.push(c), run: async () => ({ ok: false, reason: 'timeout' }) }));
  failed.start(['aa']);
  await settled(failed);
  assert.deepEqual(reports, [
    { check_done: 1, check_clean: 0, finding_question: 0, finding_last: 1, finding_other: 0 },
    { check_done: 1, check_clean: 1, finding_question: 0, finding_last: 0, finding_other: 0 },
    { check_failed: 1 },
  ]);
  // A report that throws never loses the result.
  const safe = new CheckJobs(deps({ report: () => { throw new Error('no core'); } }));
  safe.start(['aa']);
  assert.equal((await settled(safe)).state, 'done');
});

test('findings: the better part is shown only when it is in the proposed translation', () => {
  const checked = [{ id: 'r1p1', src: 'The reader opens.', out: '読者が開きます。', role: 'prose' }];
  const answer = { findings: [{ piece: 'r1p1', problem: 'meaning', explanation: 'e', proposed: 'リーダーが開きます。', english_phrase: 'reader', shown_phrase: '読者', better_phrase: '閲覧ソフト' }] };
  const f = findingsOf(answer, checked, () => [])!.findings[0];
  assert.deepEqual([f.shownPhrase, f.betterPhrase, f.proposed], ['', '', 'リーダーが開きます。']);
});

test('schema: the short form is required', () => {
  assert.deepEqual([...CHECK_SCHEMA.properties.findings.items.required].sort(), ['better_phrase', 'english_phrase', 'explanation', 'piece', 'problem', 'proposed', 'shown_phrase']);
});

test('prompt: a long chat keeps its newest reply; the text before is shown once for a run of table cells', () => {
  // Four blocks of 5,000 English characters: only the two newest fit into 12,000.
  const block = (id: string, at: number) => rec(id, at, Array.from({ length: 5 }, (_, i) => ({ src: `${id}${i} `.padEnd(1000, 'x'), out: `訳${id}${i}` })));
  const p = buildPrompt([block('d', 4), block('c', 3), block('b', 2), block('a', 1)], 'Japanese');
  assert.deepEqual([p.checked[0].id, p.checked.at(-1)!.id, p.checked.length, p.omitted], ['r2p4', 'r4p5', 12, 8]);
  assert.ok(p.prompt.includes('訳d4') && !p.prompt.includes('訳a0'));
  // 40 cells with the same 300 characters before them: shown once, and counted once.
  const before = 'b'.repeat(300);
  const table = rec('t', 1, Array.from({ length: 40 }, (_, i) => ({ src: `cell ${i}`, role: 'table', before })));
  const q = buildPrompt([table], 'Japanese', { english: 12_000, total: 4000 });
  assert.deepEqual([q.checked.length, q.omitted, q.prompt.split('Text before: ').length - 1], [40, 0, 1]);
  // The paragraph above the table is in the prompt: no cell repeats it.
  const under = rec('t', 1, [{ src: before }, ...Array.from({ length: 5 }, (_, i) => ({ src: `cell ${i}`, role: 'table', before }))]);
  assert.ok(!buildPrompt([under], 'Japanese').prompt.includes('Text before: '));
  // Cut inside the table: the first cell that stays gets the text before.
  const cut = buildPrompt([table], 'Japanese', { english: 12_000, total: 1000 });
  assert.ok(cut.omitted > 0 && cut.chars <= 1000);
  assert.equal(cut.prompt.split('Text before: ').length - 1, 1);
});

test('job: the source names the checked text, exactly the chosen records are read, and an incomplete check is not counted as clean', async () => {
  const read: string[] = [];
  const reports: Array<Record<string, number>> = [];
  const long = (id: string, at: number) => rec(id, at, Array.from({ length: 9 }, (_, i) => ({ src: `${id}${i}`.padEnd(1000, 'x'), out: `訳${id}${i}` })));
  const store: Record<string, RecentRecord> = { aa: long('aa', 1), bb: long('bb', 2), cc: rec('cc', 3, [{ src: 'Late.', status: 'late', out: 'Late.' }]) };
  const jobs = new CheckJobs(
    deps({
      fetchRecord: async (id) => (read.push(id), store[id]),
      run: async () => ({ ok: true, structured: { findings: [] } }),
      report: (c) => reports.push(c),
    }),
  );
  jobs.start(['cc', 'bb', 'aa']);
  const s = await settled(jobs);
  assert.deepEqual(read, ['cc', 'bb', 'aa']);
  assert.equal(s.state, 'done');
  // The newest block that the person saw translated.
  assert.deepEqual(s.source, { folder: 'proj', at: 2, first: '訳bb0' });
  assert.deepEqual([s.result!.checked, s.result!.omitted, s.result!.notShown, s.result!.findings.length], [12, 6, 1, 0]);
  assert.equal(reports[0].check_clean, 0);
  // Nothing left out, but one block stayed English: also not the whole reply.
  store.bb = rec('bb', 2, [{ src: 'Short.' }]);
  jobs.start(['cc', 'bb']);
  const t = await settled(jobs);
  assert.deepEqual([t.state, t.result!.omitted, t.result!.notShown, reports[1].check_clean], ['done', 0, 1, 0]);
});

test('job: unusable entries beside good ones are counted in the result', async () => {
  const jobs = new CheckJobs(deps({ run: async () => ({ ok: true, structured: { findings: [{ piece: 'r1p1', problem: 'meaning', explanation: 'e', proposed: 'リーダーが開きます。' }, { piece: 'r9p9' }] } }) }));
  jobs.start(['aa']);
  const s = await settled(jobs);
  assert.deepEqual([s.state, s.result!.findings.length, s.result!.dropped], ['done', 1, 1]);
});

test('job: clearing the stored translations stops a check at every point and forgets its result', async () => {
  // While the records come: no Claude run.
  let give: ((r: RecentRecord) => void) | undefined;
  const d = deps({ fetchRecord: () => new Promise((r) => (give = r)) });
  const jobs = new CheckJobs(d);
  jobs.start(['aa']);
  let cleared: (() => void) | undefined;
  const clearing = jobs.clear(() => new Promise<void>((r) => (cleared = r)));
  // At once: the panel sees the new count before the core has answered.
  assert.deepEqual([jobs.status(), jobs.brief()], [{ state: 'none' }, { id: null, state: 'none', clears: 1 }]);
  // Until the core has cleared, no check starts: its records may still be the old ones.
  assert.deepEqual([jobs.maintenance, jobs.start(['aa'])], [true, { state: 'none', refused: 'maintenance' }]);
  cleared!();
  await clearing;
  // The count changes again, so that the panel loads the new list.
  assert.deepEqual([jobs.maintenance, jobs.brief().clears], [false, 2]);
  give!(rec('aa', 1, [{ src: 'Old text.' }]));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual([d.runs, jobs.status().state], [0, 'none']);
  // While the explanations are translated: the request is cancelled, no result appears.
  let translating: AbortSignal | undefined;
  const second = new CheckJobs(
    deps({
      translate: (_texts, signal) =>
        new Promise((_resolve, reject) => {
          translating = signal;
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    }),
  );
  second.start(['aa']);
  for (let i = 0; i < 50 && !translating; i++) await new Promise((r) => setTimeout(r, 5));
  await second.clear(async () => {});
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual([translating!.aborted, second.status().state], [true, 'none']);
  // The slot is free again, and a finished result is forgotten too.
  const third = new CheckJobs(deps());
  third.start(['aa']);
  assert.equal((await settled(third)).state, 'done');
  // Also when the core does not answer: the text here is forgotten, and the next check may start.
  await assert.rejects(third.clear(async () => Promise.reject(new Error('no core'))));
  assert.equal(third.status().state, 'none');
  assert.equal(third.start(['aa']).refused, undefined);
});

test('job: the language of a check stays the one of its start', async () => {
  let name = 'Japanese';
  const seen: string[] = [];
  const jobs = new CheckJobs(
    deps({
      language: () => {
        const mine = name;
        return { name: mine, hardProblems: () => (seen.push(mine), []) };
      },
      run: async ({ system, prompt }) => {
        seen.push(/into (\w+)\./.exec(system)![1], /(\w+) as shown/.exec(prompt)![1]);
        name = 'German';
        return { ok: true, structured: { findings: [{ piece: 'r1p1', problem: 'meaning', explanation: 'e', proposed: 'リーダーが開きます。' }] } };
      },
    }),
  );
  jobs.start(['aa']);
  await settled(jobs);
  assert.deepEqual(seen, ['Japanese', 'Japanese', 'Japanese']);
});

test('command: it only points at the panel; a stopped core is not called "no reply"', () => {
  const groups = groupRecords([summary('a', 's1', 2), summary('b', 's2', 1)]);
  assert.deepEqual(suggestionText({ groups }), { key: 'tcheck.chooseInPanel', ready: true });
  assert.deepEqual(suggestionText({ groups: [] }), { key: 'tcheck.none', ready: false });
  assert.deepEqual(suggestionText({ groups: [], error: 'no-core' }), { key: 'tcheck.reason.no-core', ready: false });
  assert.deepEqual(suggestionText({ groups: [], error: 'http-401' }), { key: 'tcheck.groupsFailed', vars: { error: 'http-401' }, ready: false });
});

test('job: no check starts during a restart of the core or after the end of the worker', async () => {
  const d = deps();
  const jobs = new CheckJobs(d);
  let restarted: ((v: string) => void) | undefined;
  const restart = jobs.maintain(() => new Promise<string>((r) => (restarted = r)));
  assert.equal(jobs.start(['aa']).refused, 'maintenance');
  restarted!('ready');
  assert.equal(await restart, 'ready');
  // A restart stops a running check and keeps a finished result.
  jobs.start(['aa']);
  assert.equal((await settled(jobs)).state, 'done');
  const { clears } = jobs.brief();
  await jobs.maintain(async () => {});
  // The records of the core are gone: the panel must load its list again.
  assert.deepEqual([jobs.status().state, jobs.brief().clears], ['done', clears + 1]);
  const slow = new CheckJobs(deps({ run: ({ signal }) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ok: false, reason: 'cancelled' }))) }));
  slow.start(['aa']);
  await new Promise((r) => setTimeout(r, 10));
  await slow.maintain(async () => {});
  assert.equal(slow.status().state, 'cancelled');
  jobs.dispose();
  assert.deepEqual([jobs.start(['aa']).refused, d.runs], ['maintenance', 1]);
});

test('job: the slot stays taken while the program may still run, although the person has the result', async () => {
  let over: (() => void) | undefined;
  const jobs = new CheckJobs(deps({ run: async () => ({ ok: false, reason: 'timeout', ended: new Promise<void>((r) => (over = r)) }) }));
  jobs.start(['aa']);
  const s = await settled(jobs);
  assert.deepEqual([s.state, s.reason], ['failed', 'timeout']);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(jobs.start(['aa']).refused, 'stopping');
  over!();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(jobs.start(['aa']).refused, undefined);
});

test('prompt: records of the same millisecond keep the order of the chat; a piece above the limit has its own reason', async () => {
  // Newest first, as the list gives them.
  const p = buildPrompt([rec('b', 7, [{ src: 'Second.' }]), rec('a', 7, [{ src: 'First.' }])], 'Japanese');
  assert.deepEqual(p.checked.map((c) => c.src), ['First.', 'Second.']);
  const jobs = new CheckJobs(deps({ fetchRecord: async () => rec('aa', 1, [{ src: 'x'.repeat(12_001) }]) }));
  jobs.start(['aa']);
  assert.equal((await settled(jobs)).reason, 'piece-too-large');
});
