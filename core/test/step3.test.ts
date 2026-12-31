// Step 3: MCP over HTTP in the core (`/mcp`), the structured endpoint for question cards
// (`/translate/items`), and the write contract of the document tool.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startCore, type Core } from '../src/app.ts';
import type { Backend, PieceRequest, Translation } from '../src/backends/backend.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { translateDocument } from '../src/doc.ts';
import { ja } from '../src/languages/ja.ts';

const seen: string[] = [];
const fake: Backend = {
  cacheId: 'fake|step3',
  maxConcurrency: 1,
  remote: false,
  attempts: (f) => [f],
  warm() {},
  status: () => ({ type: 'fake' }),
  async stop() {},
  stopSync() {},
  translate: async (req: PieceRequest): Promise<Translation> => {
    seen.push(req.text);
    if (req.text.includes('Unlucky')) throw new Error('the model failed');
    return { text: `訳:${req.text}`, truncated: false };
  },
};

async function start(over: Partial<Config> = {}): Promise<Core> {
  const dataDir = mkdtempSync(join(tmpdir(), 'sr-step3-'));
  // A configured translator on this PC (the fake answers); see `readiness`.
  const base = loadConfig({ SOLOMONS_RING_DATA: dataDir, SOLOMONS_RING_PLAMO_URL: 'http://127.0.0.1:1' });
  return startCore({ ...base, port: 0, commonGlossary: join(dataDir, 'none.txt'), ...over }, { log: () => {}, backend: fake });
}

function call(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<{ status: number; json: any; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

const rpc = (id: number, method: string, params?: unknown) => ({ jsonrpc: '2.0', id, method, params });
const toolCall = (id: number, args: unknown) => rpc(id, 'tools/call', { name: 'translate_document', arguments: args });

test('mcp: initialize and tools/list without a token; wrong token, Origin and GET are refused', async () => {
  const core = await start();
  try {
    const init = await call(core.port, 'POST', '/mcp', {}, rpc(1, 'initialize', { protocolVersion: '2025-06-18' }));
    assert.deepEqual([init.status, init.json.result.protocolVersion, init.json.result.serverInfo.name], [200, '2025-06-18', 'solomons-ring']);
    const newer = await call(core.port, 'POST', '/mcp', {}, rpc(2, 'initialize', { protocolVersion: '2099-01-01' }));
    assert.equal(newer.json.result.protocolVersion, '2026-07-28');
    const list = await call(core.port, 'POST', '/mcp', {}, rpc(3, 'tools/list'));
    const tool = list.json.result.tools[0];
    assert.equal(tool.name, 'translate_document');
    assert.deepEqual(Object.keys(tool.inputSchema.properties), ['path', 'cwd', 'force', 'cancel']);
    assert.match(tool.description, /Japanese copy/);
    const discover = await call(core.port, 'POST', '/mcp', {}, rpc(4, 'server/discover'));
    assert.equal(discover.json.error.code, -32601);
    const note = await call(core.port, 'POST', '/mcp', {}, { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(note.status, 202);
    assert.equal((await call(core.port, 'POST', '/mcp', { authorization: 'Bearer x' }, rpc(5, 'ping'))).status, 401);
    assert.equal((await call(core.port, 'POST', '/mcp', { authorization: `Bearer ${core.token}` }, rpc(6, 'ping'))).status, 200);
    assert.equal((await call(core.port, 'POST', '/mcp', { origin: 'https://evil.example' }, rpc(7, 'ping'))).status, 403);
    assert.equal((await call(core.port, 'POST', '/mcp', { host: 'evil.example' }, rpc(8, 'ping'))).status, 403);
    const get = await call(core.port, 'GET', '/mcp');
    assert.deepEqual([get.status, get.headers.allow], [405, 'POST']);
  } finally {
    core.close('test');
  }
});

test('mcp: translate_document over HTTP, then only the changed paragraphs', async () => {
  const core = await start();
  const dir = mkdtempSync(join(tmpdir(), 'sr-mcpdoc-'));
  const src = join(dir, 'guide.md');
  writeFileSync(src, '# Guide\n\nFirst paragraph.\n\nSecond paragraph.\n');
  try {
    seen.length = 0;
    const r1 = await call(core.port, 'POST', '/mcp', { authorization: `Bearer ${core.token}` }, toolCall(1, { path: src }));
    assert.equal(r1.json.result.isError, false, JSON.stringify(r1.json));
    assert.match(r1.json.result.content[0].text, /3 chunks, 3 translated/);
    const out = join(dir, 'guide.ja.md');
    assert.match(readFileSync(out, 'utf8'), /^<!-- solomons-ring: from guide\.md; lang: ja; chunks: [0-9a-f,]+ -->\n# 訳:Guide\n\n訳:First paragraph\.\n\n訳:Second paragraph\.\n$/);

    writeFileSync(src, '# Guide\n\nFirst paragraph.\n\nSecond paragraph, changed.\n');
    seen.length = 0;
    // A relative path with the agent's working directory.
    const r2 = await call(core.port, 'POST', '/mcp', { authorization: `Bearer ${core.token}` }, toolCall(2, { path: 'guide.md', cwd: dir }));
    assert.match(r2.json.result.content[0].text, /3 chunks, 1 translated, 2 kept/);
    assert.deepEqual(seen, ['Second paragraph, changed.']);
    assert.deepEqual(readdirSync(dir).sort(), ['guide.ja.md', 'guide.md']);
  } finally {
    core.close('test');
  }
});

test('mcp: HTTP calls need an absolute .md path and never take out', async () => {
  const core = await start();
  const dir = mkdtempSync(join(tmpdir(), 'sr-mcpbad-'));
  writeFileSync(join(dir, 'a.txt'), 'Hello.\n');
  writeFileSync(join(dir, 'a.md'), 'Hello.\n');
  try {
    const err = async (args: unknown) => {
      const r = await call(core.port, 'POST', '/mcp', { authorization: `Bearer ${core.token}` }, toolCall(1, args));
      assert.equal(r.json.result.isError, true, JSON.stringify(args));
      return r.json.result.content[0].text as string;
    };
    assert.match(await err({ path: 'a.md' }), /must be absolute/);
    assert.match(await err({ path: 'a.md', cwd: 'relative' }), /must be absolute/);
    assert.match(await err({ path: join(dir, 'a.txt') }), /only Markdown/);
    assert.match(await err({ path: join(dir, 'missing.md') }), /not an existing local Markdown file/);
    assert.match(await err({ path: join(dir, 'a.md'), out: join(dir, 'x.md') }), /out is not accepted/);
    assert.match(await err({}), /path is required/);
    assert.equal(existsSync(join(dir, 'a.ja.md')), false);
  } finally {
    core.close('test');
  }
});

test('items: one answer per string, English ones unchanged and marked as not translated', async () => {
  const core = await start();
  try {
    const items = ['Which option?', 'Unlucky line', '', 'もう日本語です', 'Two\n  lines'];
    const r = await call(core.port, 'POST', '/translate/items', { authorization: `Bearer ${core.token}` }, { items, session: 's' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.items, [
      { text: '訳:Which option?', translated: true },
      { text: 'Unlucky line', translated: false },
      { text: '', translated: false },
      { text: 'もう日本語です', translated: false },
      { text: '訳:Two lines', translated: true },
    ]);
    assert.deepEqual([r.json.status, r.json.language], ['partial', 'ja']);
    assert.equal((await call(core.port, 'POST', '/translate/items', {}, { items })).status, 401);
    assert.equal((await call(core.port, 'POST', '/translate/items', { authorization: `Bearer ${core.token}` }, { items: [1] })).status, 400);
    const none = await call(core.port, 'POST', '/translate/items', { authorization: `Bearer ${core.token}` }, { items: [' '] });
    assert.deepEqual([none.json.status, none.json.items], ['skipped', [{ text: ' ', translated: false }]]);
  } finally {
    core.close('test');
  }
});

const echo = async (text: string) => ({ text: `訳:${text}`, status: 'ok' });

test('doc contract: files of older versions are reused, another language is refused without force', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-contract-'));
  const src = join(dir, 'n.md');
  writeFileSync(src, 'One.\n\nTwo.\n');
  await translateDocument(src, echo, ja);
  const out = join(dir, 'n.ja.md');
  // A file written by core 0.9 has no lang field.
  writeFileSync(out, readFileSync(out, 'utf8').replace(/; lang: ja;/, ';').replace('訳:One.', '一（手直し）。'));
  const r = await translateDocument(src, echo, ja);
  assert.equal(r.reused, 2);
  assert.match(readFileSync(out, 'utf8'), /lang: ja;[\s\S]*一（手直し）。/);

  writeFileSync(out, readFileSync(out, 'utf8').replace('lang: ja;', 'lang: de;'));
  await assert.rejects(translateDocument(src, echo, ja), /written for the language "de"/);
  const f = await translateDocument(src, echo, ja, { force: true });
  assert.deepEqual([f.translated, f.reused], [2, 0]);
});

test('doc contract: the output is never the source, and no temporary file stays', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-contract-'));
  const src = join(dir, 'Readme.md');
  writeFileSync(src, 'Hello.\n');
  await assert.rejects(translateDocument(src, echo, ja, { out: join(dir, 'readme.md') }), /must not be the English document/);
  assert.equal(readFileSync(src, 'utf8'), 'Hello.\n');
  await translateDocument(src, echo, ja);
  assert.deepEqual(readdirSync(dir).sort(), ['Readme.ja.md', 'Readme.md']);
});
