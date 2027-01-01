// Step 4: the relay's settings file and the plugin's switches (the relay itself: `relay-place.test.ts`).

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readPluginState, relayConfig, writeIfChanged, writePluginState } from '../relay-setup.ts';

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

test('relay settings on macOS: its own paths and line ends', () => {
  const lines = relayConfig({ dataDir: '/data', binDir: '/data/bin', port: 8790, paused: false, fold: true }, 'darwin').split('\n');
  for (const l of ['plain = off', 'core_token_file = /data/core.token', 'instruction_file = /data/bin/instruction.md', 'log_dir = /data']) assert.ok(lines.includes(l), l);
  assert.ok(!lines.some((l) => l.endsWith('\r')));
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
