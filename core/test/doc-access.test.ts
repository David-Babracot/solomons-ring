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
    startCore({ ...loadConfig({ SOLOMONS_RING_DATA: dataDir, SOLOMONS_RING_PLAMO_URL: 'http://127.0.0.1:1' }), port: 0, commonGlossary: join(root, 'none.txt') }, { log: () => {}, backend, documents: { home, waitMs } });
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
    const other = new DocAccess(join(w.root, 'other'), () => {}, { home: w.home, waitMs: 0 });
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
  const a = new DocAccess(dir, () => {}, { home: join(dir, 'home'), waitMs: 0 });
  assert.deepEqual([await a.check(old), await a.check(fresh)], [undefined, fresh]);
  assert.deepEqual(a.state().approved, []);
  writeFileSync(join(dir, DOCUMENTS_FILE), 'broken');
  assert.equal(await new DocAccess(dir, () => {}, { home: join(dir, 'home'), waitMs: 0 }).check(fresh), undefined);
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
  const access = new DocAccess(join(dir, 'data'), () => {}, { home: join(dir, 'home'), waitMs: 0 });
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
  const a = new DocAccess(join(dir, 'data'), () => {}, { home: join(dir, 'home'), waitMs: 0 });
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
  const again = new DocAccess(join(dir, 'data'), () => {}, { home: join(dir, 'home'), waitMs: 0 });
  assert.deepEqual([await again.check(asked), await again.check(secret)], [secret, secret]);
});

test('access: a permission that cannot be stored is reported, and stored later', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const dir = tmp();
  const data = join(dir, 'data');
  mkdirSync(data);
  const file = doc(join(dir, 'x'));
  const open = () => new DocAccess(data, () => {}, { home: join(dir, 'home'), waitMs: 0 });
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
  const access = new DocAccess(join(dir, 'data'), () => {}, { home: join(dir, 'home'), waitMs: 60_000 });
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
  const access = new DocAccess(join(dir, 'data'), () => {}, { home: join(dir, 'home'), waitMs: 0 });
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
  const a = new DocAccess(join(dir, 'data'), () => {}, { home, waitMs: 0 });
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
  const access = new DocAccess(join(dir, 'data'), () => {}, { home: join(dir, 'home'), waitMs: 0 });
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
