// New Claude terminals without the relay (hook `agent.launch.before`): what replaces the relay and
// how the launch command changes.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asCommand, replacementFor, withoutRelay } from '../terminal-launch.ts';

const RELAY = 'C:\\Users\\<user>\\AppData\\Local\\solomons-ring\\bin\\solomons-ring-relay.exe';
const SPACED = 'C:\\Users\\<a user>\\AppData\\Local\\solomons-ring\\bin\\solomons-ring-relay.exe';
const CLAUDE = 'C:\\Users\\<user>\\.local\\bin\\claude.exe';
const PATH = ['C:\\Windows\\system32', 'C:\\Users\\<user>\\.local\\bin\\', 'C:\\Program Files\\nodejs'].join(';');

test('replacement: `claude` for the first Claude on PATH, else its full path', () => {
  assert.equal(replacementFor({ found: true, kind: 'exe', program: CLAUDE }, PATH, 'win32'), 'claude');
  assert.equal(replacementFor({ found: true, kind: 'exe', program: CLAUDE.toUpperCase() }, PATH, 'win32'), 'claude');
  assert.equal(replacementFor({ found: true, kind: 'exe', program: CLAUDE }, 'C:\\Windows', 'win32'), CLAUDE);
  assert.equal(replacementFor({ found: true, kind: 'exe', program: CLAUDE }, undefined, 'win32'), CLAUDE);
  assert.equal(replacementFor({ found: true, kind: 'shim', program: 'C:\\nodejs\\node.exe' }, PATH, 'win32'), 'claude');
});

test('replacement: none without a found Claude, or for a program not named claude.exe', () => {
  assert.equal(replacementFor(null, PATH, 'win32'), null);
  assert.equal(replacementFor({ found: false }, PATH, 'win32'), null);
  assert.equal(replacementFor({ found: true, kind: 'exe' }, PATH, 'win32'), null);
  assert.equal(replacementFor({ found: true, kind: 'exe', program: 'C:\\tools\\claude-code.exe' }, PATH, 'win32'), null);
});

test('command: the relay alone, with arguments, in quotes, after the call operator', () => {
  assert.equal(withoutRelay(RELAY, RELAY, 'claude'), 'claude');
  assert.equal(withoutRelay(`${RELAY} --model opus`, RELAY, 'claude'), 'claude --model opus');
  assert.equal(withoutRelay(`"${RELAY}" --resume abc`, RELAY, 'claude'), '"claude" --resume abc');
  assert.equal(withoutRelay(`& "${SPACED}" -- "fix it"`, SPACED, 'claude'), '& "claude" -- "fix it"');
  assert.equal(withoutRelay(`'${RELAY}'`, RELAY, CLAUDE), `'${CLAUDE}'`);
});

test('command: case and slashes of the path do not matter; prefixes stay', () => {
  assert.equal(withoutRelay(RELAY.toLowerCase(), RELAY, 'claude'), 'claude');
  assert.equal(withoutRelay(RELAY.replace(/\\/g, '/'), RELAY, 'claude'), 'claude');
  assert.equal(withoutRelay(`Set-Location 'C:\\work'; ${RELAY}`, RELAY, 'claude'), "Set-Location 'C:\\work'; claude");
  assert.equal(withoutRelay(`cd /d C:\\work && ${RELAY} -c`, RELAY, 'claude'), 'cd /d C:\\work && claude -c');
});

test('command: unchanged (null) for other commands', () => {
  assert.equal(withoutRelay('claude', RELAY, 'claude'), null);
  assert.equal(withoutRelay('C:\\other\\solomons-ring-relay.exe', RELAY, 'claude'), null);
  assert.equal(withoutRelay(`${RELAY}.bak`, RELAY, 'claude'), null);
  assert.equal(withoutRelay(`x${RELAY}`, RELAY, 'claude'), null);
});

// The forms that Orca 1.4.309 gives the hook (tui-agent-launch-command.ts, tui-agent-startup-shell.ts,
// powershell-call-operator.ts; read on 2026-12-14). Orca never quotes the Command itself; it quotes
// each argument for the shell, and puts `& ` before a quoted program only in PowerShell.
test('command: the forms of Orca 1.4.309 for PowerShell, cmd and Git Bash', () => {
  const ps = "'--dangerously-skip-permissions'";
  const cmd = '"--dangerously-skip-permissions"';
  // PowerShell, the Command without quotes, and in double quotes (a path with spaces).
  assert.equal(withoutRelay(`${RELAY} ${ps}`, RELAY, 'claude'), `claude ${ps}`);
  assert.equal(withoutRelay(`${RELAY} ${ps}`, RELAY, CLAUDE), `${CLAUDE} ${ps}`);
  assert.equal(withoutRelay(`& "${SPACED}" '--permission-mode' 'auto' 'fix the bug'`, SPACED, 'claude'), `& "claude" '--permission-mode' 'auto' 'fix the bug'`);
  // cmd: arguments in double quotes, no call operator.
  assert.equal(withoutRelay(`${RELAY} ${cmd}`, RELAY, 'claude'), `claude ${cmd}`);
  assert.equal(withoutRelay(`"${SPACED}" ${cmd}`, SPACED, 'claude'), `"claude" ${cmd}`);
  // Git Bash: a Command in single quotes keeps them.
  assert.equal(withoutRelay(`'${RELAY}' ${ps}`, RELAY, 'claude'), `'claude' ${ps}`);
  // A prompt that names the relay's path is an argument, not the program: only the program changes.
  assert.equal(withoutRelay(`${RELAY} ${ps} 'look at ${RELAY}'`, RELAY, 'claude'), `claude ${ps} 'look at ${RELAY}'`);
  assert.equal(withoutRelay(`${RELAY} ${ps} 'run ${RELAY} now'`, RELAY, 'claude'), `claude ${ps} 'run ${RELAY} now'`);
  assert.equal(withoutRelay(`"${SPACED}" ${cmd} "run ${SPACED} now"`, SPACED, 'claude'), `"claude" ${cmd} "run ${SPACED} now"`);
});

test('command: a full path with spaces is never written without quotes', () => {
  const spacedClaude = 'C:\\Users\\<a user>\\.local\\bin\\claude.exe';
  assert.equal(withoutRelay(RELAY, RELAY, spacedClaude), null);
  assert.equal(withoutRelay(`"${RELAY}"`, RELAY, spacedClaude), `"${spacedClaude.replace(/\\/g, '/')}"`);
});

test('command: a full path has forward slashes where Git Bash needs them', () => {
  const f = CLAUDE.replace(/\\/g, '/');
  // In double quotes always (Orca then sees `claude` in every shell); else as the relay was written.
  assert.equal(withoutRelay(`"${SPACED}" -c`, SPACED, CLAUDE), `"${f}" -c`);
  assert.equal(withoutRelay(`${RELAY.replace(/\\/g, '/')} -c`, RELAY, CLAUDE), `${f} -c`);
  assert.equal(withoutRelay(`'${RELAY.replace(/\\/g, '/')}' -c`, RELAY, CLAUDE), `'${f}' -c`);
  assert.equal(withoutRelay(`'${RELAY}' -c`, RELAY, CLAUDE), `'${CLAUDE}' -c`);
  assert.equal(withoutRelay(`${RELAY} -c`, RELAY, CLAUDE), `${CLAUDE} -c`);
});

test('the Command text of the panel: quotes only for a path that needs them', () => {
  const plain = 'C:\\Users\\user\\AppData\\Local\\solomons-ring\\bin\\solomons-ring-relay.exe';
  const spaced = plain.replace('\\user\\', '\\a user\\');
  assert.equal(asCommand(plain), plain);
  assert.equal(asCommand(spaced), `"${spaced}"`);
  // What the user pastes is found again by the launch hook.
  assert.equal(withoutRelay(`& ${asCommand(spaced)} 'x'`, spaced, 'claude'), `& "claude" 'x'`);
});

test('macOS: the replacement and the forms of a POSIX shell', () => {
  const claude = '/Users/<user>/.local/bin/claude';
  const relay = '/Users/<user>/.local/share/solomons-ring/bin/solomons-ring-relay';
  const mac = (program: string, path?: string) => replacementFor({ found: true, kind: 'exe', program }, path, 'darwin');
  assert.equal(mac(claude, '/usr/bin:/Users/<user>/.local/bin'), 'claude');
  assert.equal(mac(claude, '/usr/bin:/bin'), claude);
  assert.equal(mac('/tools/claude-code', '/tools'), null);
  assert.equal(asCommand('/Users/user/.local/share/solomons-ring/bin/solomons-ring-relay'), '/Users/user/.local/share/solomons-ring/bin/solomons-ring-relay');
  assert.equal(withoutRelay(`${relay} '--permission-mode' 'auto'`, relay, 'claude'), "claude '--permission-mode' 'auto'");
  assert.equal(withoutRelay(`cd '/work' && ${relay} -c`, relay, claude), `cd '/work' && ${claude} -c`);
  assert.equal(withoutRelay(`'${relay}' 'run ${relay}'`, relay, claude), `'${claude}' 'run ${relay}'`);
});
