import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPlamoTranslate } from '../../core/src/backends/plamo-api.ts';
import { PLAMO_BASE_URL, plamoApi } from '../panel/plamo-api.ts';

test('the PLaMo button: the trial model until the end of January 31, 2027 in Japan, then the paid one', () => {
  const model = (at: string) => plamoApi(Date.parse(at)).model;
  assert.equal(model('2027-01-02T12:00:00+09:00'), 'plamo-3.0-translate-trial');
  assert.equal(model('2027-01-31T23:59:59+09:00'), 'plamo-3.0-translate-trial');
  assert.equal(model('2027-02-01T00:00:00+09:00'), 'plamo-3.0-translate');
  // The same moment in another time zone.
  assert.equal(model('2027-01-31T15:00:00Z'), 'plamo-3.0-translate');
  assert.equal(model('2028-01-01T00:00:00Z'), 'plamo-3.0-translate');
});

test('the PLaMo button: both models go to the translation API, at the same address', () => {
  for (const now of [0, Date.parse('2030-01-01T00:00:00Z')]) {
    const filled = plamoApi(now);
    assert.ok(isPlamoTranslate(filled.model));
    assert.deepEqual({ ...filled, model: '' }, { baseUrl: PLAMO_BASE_URL, model: '', extraBody: '' });
  }
});
