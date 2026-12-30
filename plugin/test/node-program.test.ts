import assert from 'node:assert/strict';
import { win32 } from 'node:path';
import { test } from 'node:test';
import { checkEnv } from '../claude-check.ts';
import { CoreManager } from '../core-manager.ts';
import { nodeProgram, withoutRuntimeSwitches } from '../node-program.ts';

const { join } = win32;
const APP = 'C:\\Programs\\orca';
const RUNTIME = join(APP, 'resources', 'runtime', 'bun-aot', 'orca-runtime.exe');

test('node program: a worker that runs in Node or in Orca itself keeps its own program', () => {
  for (const execPath of [join(APP, 'Orca.exe'), 'C:\\nodejs\\node.exe']) assert.equal(nodeProgram({ platform: 'win32', execPath, exists: () => false }), execPath);
});

test("node program: in Orca's Bun runtime, Orca.exe above it, else node.exe on PATH, else none", () => {
  const on = (...files: string[]) => (p: string) => files.includes(p);
  const orca = join(APP, 'Orca.exe');
  const node = 'C:\\nodejs\\node.exe';
  const path = '.;"C:\\nodejs";C:\\other';
  assert.equal(nodeProgram({ platform: 'win32', execPath: RUNTIME, bun: '1.3.0', path, exists: on(orca, node) }), orca);
  assert.equal(nodeProgram({ platform: 'win32', execPath: RUNTIME, path, exists: on(orca) }), orca); // by its name alone
  assert.equal(nodeProgram({ platform: 'win32', execPath: RUNTIME, bun: '1.3.0', path, exists: on(node, 'node.exe') }), node);
  assert.equal(nodeProgram({ platform: 'win32', execPath: RUNTIME, bun: '1.3.0', path, exists: () => false }), null);
  assert.equal(nodeProgram({ platform: 'win32', execPath: RUNTIME, bun: '1.3.0', exists: () => false }), null);
});

test('node program: on macOS, the Orca of the app above the runtime, else node on PATH', () => {
  const app = '/Applications/Orca.app/Contents';
  const execPath = `${app}/Resources/runtime/bun-aot/orca-runtime`;
  const on = (...files: string[]) => (p: string) => files.includes(p);
  const mac = (exists: (p: string) => boolean) => nodeProgram({ platform: 'darwin', execPath, bun: '1.3.0', path: 'bin:/usr/bin:/opt/homebrew/bin', exists });
  assert.equal(mac(on(`${app}/MacOS/Orca`, '/opt/homebrew/bin/node')), `${app}/MacOS/Orca`);
  assert.equal(mac(on('/opt/homebrew/bin/node', 'bin/node')), '/opt/homebrew/bin/node');
  assert.equal(mac(() => false), null);
});

test("node program: the runtime's own switches reach neither the core nor Claude", () => {
  const env = { PATH: 'p', BUN_OPTIONS: '--smol', bun_be_bun: '1', BUN_INSTALL: 'x' };
  assert.deepEqual(withoutRuntimeSwitches(env), { PATH: 'p', BUN_INSTALL: 'x' });
  assert.equal(checkEnv(env).BUN_OPTIONS, undefined);
});

test('manager: a core that cannot be started fails at once, with the reason', async () => {
  const m = new CoreManager({
    version: '1',
    ownerPid: 1,
    health: async () => undefined,
    post: async () => 0,
    spawnCore: () => {
      throw new Error('no program');
    },
    sleep: async () => assert.fail('no wait'),
    log: () => {},
  });
  assert.deepEqual(await m.ensure(), { kind: 'failed', reason: 'no program' });
});
