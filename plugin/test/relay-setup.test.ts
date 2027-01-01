// Step 4: the relay at a stable path, its settings file, and the plugin's switches.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { INSTRUCTION, installRelay, readPluginState, RELAY_EXE, relayConfig, writeIfChanged, writePluginState } from '../relay-setup.ts';

function world() {
  const root = mkdtempSync(join(tmpdir(), 'sr-relay-'));
  mkdirSync(join(root, 'plugin'));
  const files = { sourceExe: join(root, 'plugin', RELAY_EXE), sourceInstruction: join(root, 'plugin', INSTRUCTION), binDir: join(root, 'data', 'bin') };
  writeFileSync(files.sourceExe, 'relay v1');
  writeFileSync(files.sourceInstruction, 'Reply in English.');
  return { root, files };
}

test('relay setup: first copy, then nothing while the version is the same', () => {
  const { files } = world();
  const first = installRelay(files);
  assert.equal(first.status, 'installed');
  assert.equal(first.replaced, undefined, 'no chat can run with an older relay');
  assert.equal(first.path, join(files.binDir, RELAY_EXE));
  assert.equal(readFileSync(first.path, 'utf8'), 'relay v1');
  assert.equal(readFileSync(join(files.binDir, INSTRUCTION), 'utf8'), 'Reply in English.');
  assert.equal(installRelay(files).status, 'current');
  assert.deepEqual(readdirSync(files.binDir).sort(), [INSTRUCTION, RELAY_EXE].sort(), 'no temporary file stays');
});

test('relay setup: a new version replaces the copy; a copy in use is renamed and deleted later', () => {
  const { files } = world();
  installRelay(files);
  writeFileSync(files.sourceExe, 'relay v2');
  assert.deepEqual(installRelay(files), { status: 'installed', path: join(files.binDir, RELAY_EXE), replaced: true });
  assert.equal(installRelay(files).replaced, undefined);
  assert.equal(readFileSync(join(files.binDir, RELAY_EXE), 'utf8'), 'relay v2');

  // A running chat holds the file: deleting it or replacing it fails, renaming it works (Windows).
  writeFileSync(files.sourceExe, 'relay v3');
  const locked = new Set([join(files.binDir, RELAY_EXE)]);
  const lockedFs = {
    unlink(p: string) {
      if (locked.has(p)) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      unlinkSync(p);
    },
    rename(from: string, to: string) {
      if (locked.has(to) && existsSync(to)) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      renameSync(from, to);
      if (locked.delete(from)) locked.add(to);
    },
  };
  assert.equal(installRelay(files, lockedFs).status, 'installed');
  assert.equal(readFileSync(join(files.binDir, RELAY_EXE), 'utf8'), 'relay v3');
  const old = join(files.binDir, 'solomons-ring-relay.1.old');
  assert.equal(readFileSync(old, 'utf8'), 'relay v2');

  // Still in use at the next start: it stays. Free again: it goes.
  installRelay(files, lockedFs);
  assert.ok(existsSync(old));
  locked.clear();
  installRelay(files, lockedFs);
  assert.ok(!existsSync(old));
  assert.deepEqual(readdirSync(files.binDir).filter((n) => n.endsWith('.new')), [], 'no staging file stays');
});

test('relay setup: when the new copy cannot take the place, the old one comes back (review after step 4)', () => {
  const { files } = world();
  installRelay(files);
  writeFileSync(files.sourceExe, 'relay v2');
  const target = join(files.binDir, RELAY_EXE);
  let aside = '';
  const failingFs = {
    unlink: unlinkSync,
    rename(from: string, to: string) {
      // The direct replace fails (in use); moving aside works; the new file then fails (antivirus).
      if (to === target && from.endsWith('.new')) {
        if (!aside && existsSync(target)) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        if (aside) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      if (from === target) aside = to;
      renameSync(from, to);
    },
  };
  const r = installRelay(files, failingFs);
  assert.equal(r.status, 'failed');
  assert.equal(readFileSync(target, 'utf8'), 'relay v1', 'the old relay is back at the path of the Command setting');
  assert.deepEqual(readdirSync(files.binDir).filter((n) => n.endsWith('.new') || n.endsWith('.old')), []);
});

test('relay setup: a plugin without a relay says so', () => {
  const { files } = world();
  unlinkSync(files.sourceExe);
  const r = installRelay(files);
  assert.equal(r.status, 'no-source');
  assert.match(r.detail ?? '', /no relay/);
  assert.ok(existsSync(files.binDir), 'the folder exists for the settings file');
});

test('relay settings: no claude line, no core start, the switches, Windows line ends', () => {
  const text = relayConfig({ dataDir: 'C:\\Data', binDir: 'C:\\Data\\bin', port: 8790, paused: true, fold: false }, 'win32');
  const lines = text.split('\r\n');
  assert.ok(lines.includes('plain = on'));
  assert.ok(lines.includes('fold = off'));
  assert.ok(lines.includes('core = 127.0.0.1:8790'));
  assert.ok(lines.includes('core_token_file = C:\\Data\\core.token'));
  assert.ok(lines.includes('instruction_file = C:\\Data\\bin\\instruction.md'));
  assert.ok(lines.includes('log_dir = C:\\Data'));
  assert.ok(!lines.some((l) => /^(claude|core_start)\s*=/.test(l)));
  assert.match(relayConfig({ dataDir: 'C:\\D', binDir: 'C:\\D\\bin', port: 8790, paused: false, fold: true }, 'win32'), /plain = off\r\n[\s\S]*fold = on/);
});

test('relay settings on macOS: its own paths and line ends; the copy can run', () => {
  const lines = relayConfig({ dataDir: '/data', binDir: '/data/bin', port: 8790, paused: false, fold: true }, 'darwin').split('\n');
  for (const l of ['plain = off', 'core_token_file = /data/core.token', 'instruction_file = /data/bin/instruction.md', 'log_dir = /data']) assert.ok(lines.includes(l), l);
  assert.ok(!lines.some((l) => l.endsWith('\r')));
  if (process.platform !== 'win32') {
    const { files } = world();
    assert.ok(statSync(installRelay(files).path).mode & 0o100);
  }
});

test('plugin state: defaults, round trip, and a write only on change', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-state-'));
  assert.deepEqual(readPluginState(dir), { paused: false, fold: true, autoDocuments: true, locale: 'en' });
  writePluginState(dir, { paused: true, fold: true, autoDocuments: false, locale: 'ja' });
  assert.deepEqual(readPluginState(dir), { paused: true, fold: true, autoDocuments: false, locale: 'ja' });
  // The notice after an update stays until the user closes it.
  writePluginState(dir, { ...readPluginState(dir), relayUpdatedAt: 5 });
  assert.equal(readPluginState(dir).relayUpdatedAt, 5);
  writeFileSync(join(dir, 'plugin.json'), '{"relayUpdatedAt":"x"}');
  assert.equal('relayUpdatedAt' in readPluginState(dir), false);
  const f = join(dir, 'x.txt');
  assert.equal(writeIfChanged(f, 'a'), true);
  assert.equal(writeIfChanged(f, 'a'), false);
  assert.equal(writeIfChanged(f, 'b'), true);
});
