// Core 0.21.0: which documents a caller without the token may have translated, the cancel function
// and the time limit of the document tool.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { startCore, type Core } from '../src/app.ts';
import type { Backend, PieceRequest } from '../src/backends/backend.ts';
import { loadConfig } from '../src/config.ts';
import { DocAccess, DOCUMENTS_FILE, REFUSED } from '../src/doc-access.ts';
import { ja } from '../src/languages/ja.ts';
import { callTool, cancelDocuments, documentRuns, type ToolContext } from '../src/mcp-protocol.ts';

const tmp = () => realpathSync.native(mkdtempSync(join(tmpdir(), 'sr-access-')));
const doc = (folder: string, name = 'a.md') => {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, name);
  writeFileSync(file, 'Hello.\n');
  return file;
};
const backend = {
  cacheId: 'fake|access',
  maxConcurrency: 1,
  remote: false,
  attempts: (f: unknown) => [f],
  warm() {},
  status: () => ({ type: 'fake' }),
  async stop() {},
  stopSync() {},
  translate: async (q: PieceRequest) => ({ text: `訳:${q.text}`, truncated: false }),
} as unknown as Backend;

async function world(waitMs = 0) {
  const root = tmp();
  const home = join(root, 'home');
  mkdirSync(home);
  const dataDir = join(root, 'data');
  const begin = () =>
    startCore({ ...loadConfig({ SOLOMONS_RING_DATA: dataDir, SOLOMONS_RING_PLAMO_URL: 'http://127.0.0.1:1' }), port: 0, commonGlossary: join(root, 'none.txt') }, { log: () => {}, backend, documents: { temp: '', home, waitMs } });
  let core: Core = await begin();
  const post = async (path: string, body: unknown, token = true) => {
    const r = await fetch(`http://127.0.0.1:${core.port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${core.token}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: r.status, json: (await r.json()) as any };
  };
  const tool = async (args: unknown, token = false): Promise<string> =>
    (await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'translate_document', arguments: args } }, token)).json.result.content[0].text;
  const state = async () => (await (await fetch(`http://127.0.0.1:${core.port}/documents`, { headers: { Authorization: `Bearer ${core.token}` } })).json()) as any;
  return {
    root,
    home,
    dataDir,
    post,
    tool,
    state,
    get core() {
      return core;
    },
    restart: async () => {
      core.close('test');
      core = await begin();
    },
  };
}

test('access: without the token only documents in a folder of work; the answer does not tell whether a file exists', async () => {
  const w = await world();
  try {
    const file = doc(join(w.home, 'project', 'notes'));
    assert.equal(await w.tool({ path: file }), REFUSED);
    assert.equal(await w.tool({ path: join(w.home, 'project', 'missing.md') }), REFUSED);
    assert.equal(existsSync(join(dirname(file), 'a.ja.md')), false);
    // With the token everything is as before.
    assert.match(await w.tool({ path: file }, true), /1 translated/);

    // A chat reply through the relay names the working folder of the chat.
    await w.post('/translate', { text: 'A reply.', session: 's1', cwd: join(w.home, 'project') });
    assert.match(await w.tool({ path: file }), /1 kept/);
    assert.match(await w.tool({ path: join(w.home, 'project', 'missing.md') }), /not an existing local Markdown file/);
    // A folder with the same beginning is another folder.
    assert.equal(await w.tool({ path: doc(join(w.home, 'project-private')) }), REFUSED);
    await w.restart();
    assert.match(await w.tool({ path: file }), /1 kept/, 'known after a restart of the core');
  } finally {
    w.core.close('test');
  }
});

test('access: what names no folder of work', async () => {
  const w = await world();
  try {
    const file = doc(join(w.home, 'x'));
    // The home folder and everything above it, other programs, and the panel itself.
    for (const cwd of [w.home, w.root, '/', 'relative', 5]) await w.post('/translate', { text: 'A reply.', session: 's1', cwd });
    await w.post('/translate', { text: 'A card.', session: 'argus', kind: 'document', cwd: join(w.home, 'x') });
    await w.post('/translate/items', { items: ['Text.'], session: 'setup-panel', cwd: join(w.home, 'x') });
    await w.post('/translate', { text: 'No session.', cwd: join(w.home, 'x') });
    assert.equal(await w.tool({ path: file }), REFUSED);
    for (const path of ['/documents/expect', '/documents/folder', '/documents/allow', '/documents/remove', '/documents/cancel']) {
      assert.equal((await w.post(path, { path: file, folder: w.home, id: 'x' }, false)).status, 401, path);
    }
    assert.equal((await fetch(`http://127.0.0.1:${w.core.port}/documents`)).status, 401);
    assert.equal((await w.post('/documents/expect', { path: 'a.md' })).status, 400);
    // The worker reports the folder of a terminal agent.
    assert.equal((await w.post('/documents/folder', { folder: join(w.home, 'x') })).status, 200);
    assert.match(await w.tool({ path: file }), /1 translated/);
  } finally {
    w.core.close('test');
  }
});

test('access: a document that the relay announced, also when the announcement comes a little later', async () => {
  const w = await world(20_000);
  try {
    const file = doc(w.home);
    const answer = w.tool({ path: 'a.md', cwd: w.home });
    await new Promise((r) => setTimeout(r, 100));
    await w.post('/documents/expect', { path: file });
    assert.match(await answer, /1 translated/);
    // Only this document, not its folder.
    const other = new DocAccess(join(w.root, 'other'), () => {}, { temp: '', home: w.home, waitMs: 0 });
    other.expect(file);
    assert.deepEqual([await other.check(file), await other.check(doc(w.home, 'b.md'))], [file, undefined]);
  } finally {
    w.core.close('test');
  }
});

test('access: a link out of the folder of work is refused; for Claude the file that it means now is translated', { skip: process.platform === 'win32' }, async () => {
  const w = await world();
  try {
    const secret = doc(join(w.home, 'secret'));
    const link = join(w.home, 'project', 'link.md');
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(secret, link);
    symlinkSync(dirname(secret), join(dirname(link), 'folder'));
    await w.post('/documents/folder', { folder: dirname(link) });
    assert.equal(await w.tool({ path: link }), REFUSED);
    assert.equal(await w.tool({ path: join(dirname(link), 'folder', 'a.md') }), REFUSED);
    await w.post('/documents/expect', { path: link });
    assert.match(await w.tool({ path: link }), /1 translated/);
    // The copy lies beside the real file, and the link gives no right to its next target.
    assert.deepEqual([existsSync(join(dirname(secret), 'a.ja.md')), existsSync(join(dirname(link), 'link.ja.md'))], [true, false]);
    const other = doc(join(w.home, 'other'), 'b.md');
    rmSync(link);
    symlinkSync(other, link);
    assert.equal(await w.tool({ path: link }), REFUSED);
  } finally {
    w.core.close('test');
  }
});

test('access: the user allows a refused document in the panel and takes it back', async () => {
  const w = await world();
  try {
    const far = doc(join(w.home, 'far'));
    const atHome = doc(w.home);
    for (const p of [far, atHome, far]) assert.equal(await w.tool({ path: p }), REFUSED);
    const { blocked } = await w.state();
    // The newest first, each once; a file in the home folder is allowed alone.
    assert.deepEqual(blocked.map((b: any) => [b.name, b.folder, b.scope]), [['a.md', dirname(far), 'folder'], ['a.md', w.home, 'file']]);
    const answer = async (path: string, body: unknown) => (await w.post(path, body)).json.result;
    for (const b of blocked) assert.equal(await answer('/documents/allow', { id: b.id }), 'ok');
    assert.equal(await answer('/documents/allow', { id: blocked[0].id }), 'unknown');
    await w.restart();
    assert.match(await w.tool({ path: far }), /1 translated/);
    assert.match(await w.tool({ path: atHome }), /1 translated/);
    assert.equal(await w.tool({ path: doc(w.home, 'b.md') }), REFUSED);
    assert.deepEqual((await w.state()).approved, [atHome, dirname(far)].sort());
    assert.equal(await answer('/documents/remove', { path: dirname(far) }), 'ok');
    assert.equal(await answer('/documents/remove', { path: dirname(far) }), 'unknown');
    assert.equal(await w.tool({ path: far }), REFUSED);
  } finally {
    w.core.close('test');
  }
});

test('access: folders are forgotten after 30 days, and a broken file is no problem', async () => {
  const dir = tmp();
  const [old, fresh] = [doc(join(dir, 'old')), doc(join(dir, 'fresh'))];
  const day = 24 * 60 * 60_000;
  writeFileSync(join(dir, DOCUMENTS_FILE), JSON.stringify({ folders: { [dirname(old)]: Date.now() - 31 * day, [dirname(fresh)]: Date.now() - 29 * day, '/': Date.now(), x: 'y' }, approved: [5, { path: 'relative', as: 'x' }] }));
  const a = new DocAccess(dir, () => {}, { temp: '', home: join(dir, 'home'), waitMs: 0 });
  assert.deepEqual([await a.check(old), await a.check(fresh)], [undefined, fresh]);
  assert.deepEqual(a.state().approved, []);
  writeFileSync(join(dir, DOCUMENTS_FILE), 'broken');
  assert.equal(await new DocAccess(dir, () => {}, { temp: '', home: join(dir, 'home'), waitMs: 0 }).check(fresh), undefined);
});

/** A tool whose translator waits at a gate, so that no test depends on the speed of the computer. */
function gated() {
  let open = () => {};
  const gate = new Promise<void>((r) => (open = r));
  const seen: string[] = [];
  const ctx: ToolContext = {
    entrance: 'http',
    waitMs: 0,
    language: async () => ja,
    translator: () => async (text) => {
      seen.push(text);
      if (text.startsWith('Wait')) await gate;
      return { text: `訳:${text}`, status: 'ok' };
    },
  };
  const call = async (args: unknown, more: Partial<ToolContext> = {}) => (await callTool('translate_document', args, { ...ctx, ...more })).content[0].text;
  return { open, seen, call };
}
const until = async (what: () => boolean) => {
  for (let i = 0; i < 1000 && !what(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(what(), 'the condition did not come true within 20 s');
};

test('cancel: a running and a waiting document stop, write nothing, and the next one goes on', async () => {
  const dir = tmp();
  const g = gated();
  for (const f of ['a', 'b', 'c']) writeFileSync(join(dir, `${f}.md`), f === 'c' ? 'Go.\n' : 'First.\n\nWait here.\n\nLast.\n');
  const [a, b, c] = ['a', 'b', 'c'].map((f) => join(dir, `${f}.md`));
  const first = g.call({ path: a }, { waitMs: 60_000 });
  await until(() => g.seen.includes('Wait here.'));
  assert.match(await g.call({ path: b }), /waits for another one/);
  assert.match(await g.call({ path: c }), /waits for another one/);
  assert.deepEqual(documentRuns().map((r) => [r.name, r.folder, r.running, r.done, r.total]), [['a.md', dir, true, 1, 3], ['b.md', dir, false, 0, 0], ['c.md', dir, false, 0, 0]]);
  // From the tool, and from the panel by the id.
  const waiting = g.call({ path: b }, { waitMs: 60_000 });
  assert.match(await g.call({ path: b, cancel: true }), /^Cancelled/);
  // Its caller gets the answer at once, although another document still runs.
  assert.match(await waiting, /was cancelled; nothing was written/);
  assert.equal(cancelDocuments(documentRuns()[0].id), 1);
  assert.match(await first, /was cancelled; nothing was written/);
  // The gate is still closed: the waiting document does not wait for the cancelled one.
  await until(() => existsSync(join(dir, 'c.ja.md')));
  assert.deepEqual([existsSync(join(dir, 'a.ja.md')), existsSync(join(dir, 'b.ja.md')), documentRuns().length], [false, false, 0]);
  assert.match(await g.call({ path: a, cancel: true }), /No translation of this document runs/);
  assert.equal(cancelDocuments('unknown'), 0);
  g.open();
  assert.match(await g.call({ path: a }, { waitMs: 60_000 }), /3 chunks, 3 translated/);
});

test('time limit: a run ends after its time, says so, and the next call starts again', async () => {
  const dir = tmp();
  const g = gated();
  const file = join(dir, 'long.md');
  writeFileSync(file, 'First.\n\nWait here.\n');
  assert.match(await g.call({ path: file }, { waitMs: 60_000, runMs: 50 }), /was stopped after 0 minutes.*call the tool again to continue/);
  assert.equal(existsSync(join(dir, 'long.ja.md')), false);
  g.open();
  assert.match(await g.call({ path: file }, { waitMs: 60_000 }), /2 translated/);
  assert.match(readFileSync(join(dir, 'long.ja.md'), 'utf8'), /訳:Wait here\./);
});

test('access: a file that is replaced between the permission and the reading is not translated', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp();
  const [work, secret] = [join(dir, 'work'), doc(join(dir, 'secret'))];
  const [first, file] = [doc(work, 'first.md'), doc(work)];
  writeFileSync(first, 'Wait here.\n');
  const access = new DocAccess(join(dir, 'data'), () => {}, { temp: '', home: join(dir, 'home'), waitMs: 0 });
  access.learn(work);
  const g = gated();
  await g.call({ path: first }, { access });
  // Allowed, and it waits for the first document. Then it becomes a link, and its folder too.
  const result = g.call({ path: file }, { access, waitMs: 60_000 });
  await until(() => documentRuns().length === 2);
  rmSync(file);
  symlinkSync(secret, file);
  g.open();
  assert.match(await result, /was moved or replaced/);
  assert.deepEqual([g.seen, existsSync(join(work, 'a.ja.md'))], [['Wait here.'], false]);
  await until(() => documentRuns().length === 0);
  rmSync(file);
  renameSync(work, join(dir, 'moved'));
  symlinkSync(dirname(secret), work);
  assert.equal(access.still(file), false);
  assert.equal(await access.check(file), undefined);
});

test('access: a refused folder that is a link shows its target before it can be allowed; the disk is not asked before', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp();
  const secret = doc(join(dir, 'secret'));
  symlinkSync(dirname(secret), join(dir, 'harmless'));
  const a = new DocAccess(join(dir, 'data'), () => {}, { temp: '', home: join(dir, 'home'), waitMs: 0 });
  const asked = join(dir, 'harmless', 'a.md');
  assert.equal(await a.check(asked), undefined);
  a.refuse(asked);
  const [shown] = a.state().blocked;
  assert.equal(shown.folder, join(dir, 'harmless'));
  assert.equal(a.approve(shown.id), 'changed');
  const [real] = a.state().blocked;
  assert.deepEqual([real.folder, a.state().approved, await a.check(asked)], [dirname(secret), [], undefined]);
  assert.equal(a.approve(real.id), 'ok');
  // By both names, also after a restart.
  const again = new DocAccess(join(dir, 'data'), () => {}, { temp: '', home: join(dir, 'home'), waitMs: 0 });
  assert.deepEqual([await again.check(asked), await again.check(secret)], [secret, secret]);
});

test('access: a permission that cannot be stored is reported, and stored later', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const dir = tmp();
  const data = join(dir, 'data');
  mkdirSync(data);
  const file = doc(join(dir, 'x'));
  const open = () => new DocAccess(data, () => {}, { temp: '', home: join(dir, 'home'), waitMs: 0 });
  const a = open();
  a.refuse(file);
  assert.equal(a.approve(a.state().blocked[0].id), 'ok');
  chmodSync(data, 0o500);
  assert.equal(a.revoke(dirname(file)), 'not-saved');
  assert.equal(await a.check(file), undefined);
  chmodSync(data, 0o700);
  a.upkeep();
  assert.equal(await open().check(file), undefined);
});

test('access: the wait for the permission is a part of the wait of the call', async () => {
  const dir = tmp();
  const access = new DocAccess(join(dir, 'data'), () => {}, { temp: '', home: join(dir, 'home'), waitMs: 60_000 });
  // Without the common limit this call would wait a minute.
  assert.equal(await gated().call({ path: doc(join(dir, 'x')) }, { access, waitMs: 20 }), REFUSED);
});

test('cancel: the translator gets no further piece of a cancelled document', async () => {
  const w = await world();
  const seen: string[] = [];
  const signals: AbortSignal[] = [];
  let open = () => {};
  const gate = new Promise<void>((r) => (open = r));
  (backend as any).translate = async (q: PieceRequest) => (seen.push(q.text), signals.push(q.signal!), await gate, { text: `訳:${q.text}`, truncated: false });
  try {
    const file = join(w.home, 'x', 'many.md');
    mkdirSync(dirname(file));
    writeFileSync(file, '- One item.\n- Two items.\n- Three items.\n');
    const answer = w.tool({ path: file }, true);
    await until(() => seen.length === 1);
    const [run] = (await w.state()).running;
    assert.equal((await w.post('/documents/cancel', { id: run.id })).json.result, 'ok');
    assert.match(await answer, /was cancelled/);
    assert.equal(signals[0].aborted, true);
    open();
    await until(() => w.core.engine.queueLength === 0);
    assert.deepEqual(seen, ['One item.']);
  } finally {
    (backend as any).translate = async (q: PieceRequest) => ({ text: `訳:${q.text}`, truncated: false });
    w.core.close('test');
  }
});

test('changes: a document that changes during its run is translated again, not given back old', async () => {
  const dir = tmp();
  const g = gated();
  const file = join(dir, 'a.md');
  writeFileSync(file, 'Wait here.\n');
  const first = g.call({ path: file }, { waitMs: 60_000 });
  await until(() => g.seen.length === 1);
  writeFileSync(file, 'New text, longer than before.\n');
  assert.match(await g.call({ path: file }, { waitMs: 60_000 }), /1 translated/);
  assert.match(await first, /^The document changed during its translation/);
  assert.match(readFileSync(join(dir, 'a.ja.md'), 'utf8'), /訳:New text/);
  g.open();
});

test('access: a copy that is a link is refused; names that differ only in case are two places for the real path', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp();
  const file = doc(join(dir, 'work'));
  const secret = join(dir, 'secret.md');
  writeFileSync(secret, '<!-- solomons-ring: from a.md; lang: ja; chunks: 000000000000 -->\nSECRET\n');
  symlinkSync(secret, join(dir, 'work', 'a.ja.md'));
  const access = new DocAccess(join(dir, 'data'), () => {}, { temp: '', home: join(dir, 'home'), waitMs: 0 });
  access.learn(join(dir, 'work'));
  assert.match(await gated().call({ path: file }, { access, waitMs: 60_000 }), /a\.ja\.md is a link/);
  assert.match(readFileSync(secret, 'utf8'), /SECRET/);
  // `still` compares exactly, whatever the disk does with the case.
  assert.equal(access.still(file.replace('/work/', '/WORK/')), false);
});

test('access: a permission taken back is stored at the end of the core, when it could not be stored before', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const w = await world();
  const file = doc(join(w.home, 'x'));
  await w.tool({ path: file });
  await w.post('/documents/allow', { id: (await w.state()).blocked[0].id });
  chmodSync(w.dataDir, 0o500);
  assert.equal((await w.post('/documents/remove', { path: dirname(file) })).json.result, 'not-saved');
  assert.equal((await w.state()).unsaved, true);
  chmodSync(w.dataDir, 0o700);
  await w.restart();
  assert.equal(await w.tool({ path: file }), REFUSED);
  w.core.close('test');
});

test('access: a link to one file in the home folder never opens the home folder', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp();
  const home = join(dir, 'home');
  const file = doc(join(home, 'notes'));
  symlinkSync(file, join(home, 'shortcut.md'));
  const a = new DocAccess(join(dir, 'data'), () => {}, { temp: '', home, waitMs: 0 });
  a.refuse(join(home, 'shortcut.md'));
  assert.equal(a.approve(a.state().blocked[0].id), 'changed');
  assert.equal(a.approve(a.state().blocked[0].id), 'ok');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'data', DOCUMENTS_FILE), 'utf8')).approved, [{ path: dirname(file), as: dirname(file) }]);
  assert.deepEqual([await a.check(file), await a.check(doc(home, 'b.md'))], [file, undefined]);
});

test('access: a replaced file tells nothing about its new target, not even its size', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp();
  const work = join(dir, 'work');
  const [first, file] = [doc(work, 'first.md'), doc(work)];
  writeFileSync(first, 'Wait here.\n');
  const big = join(dir, 'big.md');
  writeFileSync(big, 'x'.repeat(6 * 1024 * 1024));
  const access = new DocAccess(join(dir, 'data'), () => {}, { temp: '', home: join(dir, 'home'), waitMs: 0 });
  access.learn(work);
  const g = gated();
  await g.call({ path: first }, { access });
  const result = g.call({ path: file }, { access, waitMs: 60_000 });
  await until(() => documentRuns().length === 2);
  rmSync(file);
  symlinkSync(big, file);
  g.open();
  assert.match(await result, /was moved or replaced/);
  assert.match(await g.call({ path: big }, { waitMs: 60_000 }), /larger than 5 MB/);
});

// ---------------------------------------------------------------------------------------------
// Core 0.22.0: feedback of 2026-12-31 (a chat with an older relay, and a panel without a button)
// ---------------------------------------------------------------------------------------------

/** A folder with a home folder in it, and an access store that can be opened again. */
function store() {
  const dir = tmp();
  const home = join(dir, 'home');
  const open = (more: { temp?: string } = {}) => new DocAccess(join(dir, 'data'), () => {}, { temp: '', home, waitMs: 0, ...more });
  const saved = () => JSON.parse(readFileSync(join(dir, 'data', DOCUMENTS_FILE), 'utf8'));
  return { dir, home, open, saved };
}

test('refused: the entry is still there after a restart of the core, and its button works', async () => {
  const w = await world();
  try {
    const [first, second] = [doc(join(w.home, 'one')), doc(join(w.home, 'two'))];
    for (const p of [first, second]) await w.tool({ path: p });
    const before = (await w.state()).blocked;
    await w.restart();
    const after = (await w.state()).blocked;
    assert.deepEqual(after, before, 'the same entries in the same order');
    assert.deepEqual(after.map((b: any) => b.folder), [dirname(second), dirname(first)]);
    assert.equal((await w.post('/documents/allow', { id: after[1].id })).json.result, 'ok');
    assert.match(await w.tool({ path: first }), /1 translated/);
    await w.restart();
    assert.deepEqual((await w.state()).blocked.map((b: any) => b.folder), [dirname(second)], 'an allowed one does not come back');
  } finally {
    w.core.close('test');
  }
});

test('refused: the user allows a folder above the document once, for all projects in it', async () => {
  const w = await world();
  try {
    const developer = join(w.home, 'Developer');
    const file = doc(join(developer, 'design', 'proposals'));
    const other = doc(join(developer, 'other'));
    for (const p of [other, file]) assert.equal(await w.tool({ path: p }), REFUSED);
    const entry = (await w.state()).blocked.find((b: any) => b.folder === dirname(file));
    // Up to the home folder, which is never offered.
    assert.deepEqual(entry.choices, [dirname(file), join(developer, 'design'), developer]);
    for (const folder of [w.home, w.root, '/', join(w.home, 'secret'), 5, null]) {
      assert.equal((await w.post('/documents/allow', { id: entry.id, folder })).json.result, 'unknown', String(folder));
    }
    assert.deepEqual((await w.state()).approved, [], 'a folder that the panel did not show is not allowed');
    assert.equal((await w.post('/documents/allow', { id: entry.id, folder: developer })).json.result, 'ok');
    const s = await w.state();
    // The other refused document lies in this folder too, so it leaves the list.
    assert.deepEqual([s.approved, s.blocked], [[developer], []]);
    for (const p of [file, other, doc(join(developer, 'new project'))]) assert.match(await w.tool({ path: p }), /1 translated/);
    assert.equal(await w.tool({ path: doc(join(w.home, 'Developer-private')) }), REFUSED);
  } finally {
    w.core.close('test');
  }
});

test('refused: a folder above a link is the one above its target; the name of the link works too', { skip: process.platform === 'win32' }, async () => {
  const s = store();
  const secret = doc(join(s.dir, 'real', 'deep'));
  mkdirSync(join(s.dir, 'links'));
  symlinkSync(dirname(secret), join(s.dir, 'links', 'short'));
  const a = s.open();
  const asked = join(s.dir, 'links', 'short', 'a.md');
  a.refuse(asked);
  const [shown] = a.state().blocked;
  // The choice of the first list would allow the folder of the link: the target is shown first.
  assert.equal(a.approve(shown.id, join(s.dir, 'links')), 'changed');
  assert.deepEqual(a.state().approved, []);
  const [real] = a.state().blocked;
  assert.deepEqual(real.choices.slice(0, 2), [dirname(secret), join(s.dir, 'real')]);
  assert.equal(a.approve(real.id, join(s.dir, 'real')), 'ok');
  assert.deepEqual(a.state().approved, [join(s.dir, 'real')]);
  for (const x of [a, s.open()]) assert.deepEqual([await x.check(asked), await x.check(secret)], [secret, secret]);
  assert.equal(await a.check(doc(join(s.dir, 'links'), 'b.md')), undefined);
});

test('refused: a folder directly under the root is offered only for its own documents', { skip: process.platform === 'win32' }, () => {
  const a = store().open();
  a.refuse('/Volumes/disk/work/a.md');
  a.refuse('/work/a.md');
  assert.deepEqual(a.state().blocked.map((b) => b.choices), [['/work'], ['/Volumes/disk/work', '/Volumes/disk']]);
});

test('refused: a document that is translated by now leaves the list, also in the file', async () => {
  const s = store();
  const [file, later] = [doc(join(s.dir, 'x')), doc(join(s.dir, 'y'))];
  const a = s.open();
  for (const p of [file, later]) a.refuse(p);
  // A new chat announces it.
  a.expect(file);
  assert.equal(await a.check(file), file);
  assert.deepEqual(a.state().blocked.map((b) => b.folder), [dirname(later)]);
  // An agent works in the folder of the other one.
  a.learn(dirname(later));
  assert.deepEqual([a.state().blocked, s.saved().blocked, s.open().state().blocked], [[], [], []]);
});

test('refused: the list keeps five entries for a week, and ignores what is no local path', () => {
  const s = store();
  const a = s.open();
  for (let i = 0; i < 7; i++) a.refuse(join(s.dir, `p${i}`, 'a.md'));
  a.refuse(join(s.dir, 'x'.repeat(5000), 'a.md'));
  assert.deepEqual(a.state().blocked.map((b) => b.folder), [6, 5, 4, 3, 2].map((i) => join(s.dir, `p${i}`)));
  const day = 24 * 60 * 60_000;
  const entry = (name: string, at: unknown) => ({ path: join(s.dir, name, 'a.md'), as: join(s.dir, name, 'a.md'), at });
  writeFileSync(
    join(s.dir, 'data', DOCUMENTS_FILE),
    JSON.stringify({ blocked: [entry('new', Date.now() - 6 * day), entry('old', Date.now() - 8 * day), entry('bad', 'x'), { path: 'relative', as: 'relative', at: Date.now() }, 5, null] }),
  );
  assert.deepEqual(s.open().state().blocked.map((b) => b.folder), [join(s.dir, 'new')]);
});

test('refused: the answer names the cause, and the tab and the section as the panel shows them', async () => {
  const w = await world();
  try {
    const file = doc(join(w.home, 'x'));
    assert.match(REFUSED, /already open when Solomon's Ring was updated[\s\S]*new chat[\s\S]*tab "Manage", section "Documents"/);
    for (const bad of [{}, { tab: 'a' }, { tab: '', section: 'b' }, { tab: 'a\nb', section: 'b' }, { tab: 'x'.repeat(101), section: 'b' }, { tab: 1, section: 2 }]) {
      assert.equal((await w.post('/documents/labels', bad)).status, 400);
    }
    assert.equal((await w.post('/documents/labels', { tab: 'x', section: 'y' }, false)).status, 401);
    assert.equal(await w.tool({ path: file }), REFUSED);
    assert.equal((await w.post('/documents/labels', { tab: '管理', section: '文書' })).status, 200);
    assert.match(await w.tool({ path: file }), /tab "管理", section "文書"/);
    await w.restart();
    assert.match(await w.tool({ path: file }), /tab "管理", section "文書"/, 'also before the worker sends them again');
    // The same answer for a file that does not exist.
    assert.equal(await w.tool({ path: join(w.home, 'x', 'missing.md') }), await w.tool({ path: file }));
  } finally {
    w.core.close('test');
  }
});

test('access: the folder for temporary files is no folder of work, also from an older file', async () => {
  const s = store();
  const temp = join(s.dir, 'temp');
  const [inTemp, work] = [doc(join(temp, 'run1')), doc(join(s.dir, 'work'))];
  const older = s.open();
  for (const p of [inTemp, work]) older.learn(dirname(p));
  assert.equal(await older.check(inTemp), inTemp);
  const a = s.open({ temp });
  assert.deepEqual([await a.check(inTemp), await a.check(work)], [undefined, work]);
  a.learn(dirname(inTemp));
  a.learn(temp);
  a.learn(dirname(doc(join(s.dir, 'more'))));
  assert.deepEqual(Object.keys(s.saved().folders).sort(), [join(s.dir, 'more'), dirname(work)].sort());
  // Claude can still translate a document there, and the user can still allow it.
  a.expect(inTemp);
  assert.equal(await a.check(inTemp), inTemp);
  a.refuse(doc(join(temp, 'run2')));
  assert.equal(a.approve(a.state().blocked[0].id), 'ok');
  // Without the option: the folder of this system.
  const real = new DocAccess(join(s.dir, 'other'), () => {}, { home: s.home, waitMs: 0 });
  real.learn(s.dir);
  assert.equal(await real.check(work), undefined);
});

test('access: a chat in the home folder: each call is announced, also after a restart of the core', async () => {
  const w = await world();
  try {
    const file = doc(join(w.home, 'Developer', 'project'));
    const chat = async () => {
      await w.post('/translate', { text: 'A reply.', session: 's1', cwd: w.home });
      await w.post('/documents/expect', { path: file });
      return w.tool({ path: file });
    };
    assert.match(await chat(), /1 translated/);
    await w.restart();
    assert.match(await chat(), /1 kept/);
    assert.deepEqual((await w.state()).blocked, []);
  } finally {
    w.core.close('test');
  }
});
