import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chunks, outputPathFor, translateDocument } from '../src/doc.ts';
import { ja } from '../src/languages/ja.ts';

test('doc: chunks between blank lines, fenced code stays one chunk', () => {
  const md = '# Title\n\nOne line.\nSecond line.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n- a\n- b\n\n\n| x |\n|---|';
  assert.deepEqual(chunks(md), ['# Title', 'One line.\nSecond line.', '```ts\nconst a = 1;\n\nconst b = 2;\n```', '- a\n- b', '| x |\n|---|']);
  assert.equal(outputPathFor('C:/a/HANDOVER7.md', 'ja'), 'C:/a/HANDOVER7.ja.md');
});

function fake(calls: string[]) {
  return async (text: string) => {
    calls.push(text);
    return { text: text.split('\n').map((l) => (l.startsWith('#') || l.startsWith('- ') ? l.replace(/^(#+ |- )/, '$1訳:') : `訳:${l}`)).join('\n'), status: 'ok' };
  };
}

test('doc: first run, second run translates only changed chunks and keeps corrections by hand', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-doc-'));
  const src = join(dir, 'plan.md');
  writeFileSync(src, '# Plan\n\nFirst paragraph.\n\n```\ncode\n```\n\nSecond paragraph.\n');
  const calls: string[] = [];
  const r1 = await translateDocument(src, fake(calls), ja);
  assert.deepEqual([r1.chunks, r1.translated, r1.copied, r1.reused], [4, 3, 1, 0]);
  const out = join(dir, 'plan.ja.md');
  const ja1 = readFileSync(out, 'utf8');
  assert.match(ja1, /^<!-- solomons-ring: from plan\.md; lang: ja; chunks: [0-9a-f,]+ -->\n# 訳:Plan\n\n訳:First paragraph\.\n\n```\ncode\n```\n\n訳:Second paragraph\.\n$/);

  // The user corrects the first paragraph by hand; the author changes the second one and adds one.
  writeFileSync(out, ja1.replace('訳:First paragraph.', '最初の段落（手直し）。'));
  writeFileSync(src, '# Plan\n\nFirst paragraph.\n\n```\ncode\n```\n\nSecond paragraph, changed.\n\nNew paragraph.\n');
  calls.length = 0;
  const r2 = await translateDocument(src, fake(calls), ja);
  assert.deepEqual([r2.chunks, r2.translated, r2.reused], [5, 2, 3]);
  assert.deepEqual(calls, ['Second paragraph, changed.', 'New paragraph.']);
  const ja2 = readFileSync(out, 'utf8');
  assert.ok(ja2.includes('最初の段落（手直し）。'), ja2);
  assert.ok(ja2.includes('訳:Second paragraph, changed.') && ja2.includes('訳:New paragraph.'));
});

test('doc: a Japanese file that the tool did not write is not overwritten without force', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-doc-'));
  const src = join(dir, 'notes.md');
  writeFileSync(src, 'Hello.\n');
  writeFileSync(join(dir, 'notes.ja.md'), 'こんにちは（手書き）。\n');
  await assert.rejects(translateDocument(src, fake([]), ja), /not written by this tool/);
  assert.equal(readFileSync(join(dir, 'notes.ja.md'), 'utf8'), 'こんにちは（手書き）。\n');
  const r = await translateDocument(src, fake([]), ja, { force: true });
  assert.equal(r.translated, 1);
  await assert.rejects(translateDocument(join(dir, 'notes.ja.md'), fake([]), ja), /already a Japanese copy/);
});

test('doc: changed blank lines in the Japanese file stop the run without force', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-doc-'));
  const src = join(dir, 'a.md');
  writeFileSync(src, 'One.\n\nTwo.\n');
  await translateDocument(src, fake([]), ja);
  const out = join(dir, 'a.ja.md');
  writeFileSync(out, readFileSync(out, 'utf8').replace('訳:One.', '一。\n\n追加の段落。'));
  await assert.rejects(translateDocument(src, fake([]), ja), /blank lines were added or removed/);
});
