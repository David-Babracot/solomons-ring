// The document tool in the plugin: the switch for automatic translations, and the folder of a launch.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { documentState, folderOfLaunch, localFolders, problemOf } from '../documents.ts';
import { readPluginState, withoutAutoDocuments, writeInstruction, writePluginState } from '../relay-setup.ts';

const SOURCE = fileURLToPath(new URL('../../relay/instruction.md', import.meta.url));

test('documents: without the switch, the instruction asks for no automatic translation and keeps the rest', () => {
  const binDir = mkdtempSync(join(tmpdir(), 'sr-instr-'));
  const written = () => readFileSync(join(binDir, 'instruction.md'), 'utf8');
  const full = readFileSync(SOURCE, 'utf8');
  writeInstruction({ sourceInstruction: SOURCE, binDir });
  assert.equal(written(), full);
  writeInstruction({ sourceInstruction: SOURCE, binDir, autoDocuments: false });
  const short = written();
  assert.ok(full.includes('without asking first') && !short.includes('without asking first'));
  assert.match(short, /only when the user asks for a translation of a document/);
  assert.equal(short.slice(0, short.indexOf('# Markdown documents')), full.slice(0, full.indexOf('# Markdown documents')));
  // Without the section the switch would do nothing: an error, not silence.
  assert.throws(() => withoutAutoDocuments('# A\ntext\n'), /no section on documents/);
  assert.throws(() => writeInstruction({ sourceInstruction: join(binDir, 'none.md'), binDir }));
  // Japanese examples only for Japanese.
  writeInstruction({ sourceInstruction: SOURCE, binDir, language: 'de' });
  assert.ok(/[ぁ-ん一-龥]/.test(full) && !/[ぁ-ん一-龥]/.test(written()), 'no Japanese for German');
  assert.equal(written().split('\n').length, full.split('\n').length);
  assert.match(withoutAutoDocuments('# A\n\n# Markdown documents for the user\nx\n\n# Last\ny\n'), /# Last\ny\n$/);
});

test('documents: the switch is on by default and stays as the user sets it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-switch-'));
  assert.equal(readPluginState(dir).autoDocuments, true);
  writePluginState(dir, { ...readPluginState(dir), autoDocuments: false });
  assert.deepEqual(readPluginState(dir), { paused: false, fold: true, autoDocuments: false, locale: 'en' });
});

test('documents: the folder of a launch, and answers of older cores', () => {
  const path = process.platform === 'win32' ? 'C:\\work\\a' : '/work/a::b';
  assert.equal(folderOfLaunch(`d00a3f6c::${path}`), path);
  for (const id of [null, 'folder-7', 'x::relative', '']) assert.equal(folderOfLaunch(id), null);
  assert.equal(documentState({ error: 'not found' }), null);
  assert.equal(documentState(undefined), null);
  assert.deepEqual(documentState({ running: [], blocked: [], approved: ['/a'], more: 1 }), { running: [], blocked: [], approved: ['/a'], unsaved: false, wrongPort: null });
  // Before core 0.22.0 an entry had no folders to choose from.
  const entry = { id: 'x', name: 'a.md', folder: '/a', scope: 'folder' };
  assert.deepEqual(documentState({ running: [], blocked: [entry, { ...entry, choices: ['/a'] }], approved: [] })?.blocked.map((b) => b.choices), [[], ['/a']]);
  assert.equal(documentState({ running: [], blocked: [], approved: [] }, 9000)?.wrongPort, 9000);
  assert.deepEqual([{ status: 200, json: { result: 'ok' } }, { status: 200, json: { result: 'changed' } }, { status: 200, json: { result: 'x' } }, { status: 0, json: undefined }].map(problemOf), [null, 'changed', 'failed', 'failed']);
  const list = [{ path, hostId: null }, { path, hostId: 'local' }, { path, hostId: 'ssh:x' }, { path: 'relative' }, null];
  assert.deepEqual([localFolders({ workspaces: list }), localFolders(undefined)], [[path, path], []]);
});
