// Log rotation (review after step 4, #30).

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { rotateLog } from '../src/log-file.ts';

test('log: put aside above the limit only, one old part is kept, a missing file is no error', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'sr-log-')), 'core.log');
  assert.equal(rotateLog(file, 10), false);
  writeFileSync(file, '0123456789');
  assert.equal(rotateLog(file, 10), false);
  writeFileSync(`${file}.1`, 'older');
  writeFileSync(file, '0123456789+');
  assert.equal(rotateLog(file, 10), true);
  assert.equal(existsSync(file), false);
  assert.equal(readFileSync(`${file}.1`, 'utf8'), '0123456789+');
});
