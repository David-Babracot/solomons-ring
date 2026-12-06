import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withWindowsDefaults } from '../windows-env.ts';

test('windows env: the missing standard folders are added, present ones stay', () => {
  const reduced = { SystemDrive: 'D:', SystemRoot: 'D:\\WINDOWS', PATH: 'x', programfiles: 'E:\\Apps' };
  const env = withWindowsDefaults(reduced, 'win32');
  assert.equal(env.programfiles, 'E:\\Apps');
  assert.equal(env.ProgramFiles, undefined);
  assert.equal(env.ProgramW6432, 'D:\\Program Files');
  assert.equal(env.ProgramData, 'D:\\ProgramData');
  assert.equal(env['ProgramFiles(x86)'], 'D:\\Program Files (x86)');
  assert.equal(env.PATH, 'x');
  assert.deepEqual(withWindowsDefaults(reduced, 'linux'), reduced);
});
