// Core 0.17.1: an English label in backticks that the translator changed. The second try gets
// neutral names in place of the code spans (2026-12-22: `Excluded domains` became 「除外ドメイン」
// twice, and the paragraph stayed English).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PieceRequest, Translation } from '../src/backends/backend.ts';
import { ja } from '../src/languages/ja.ts';
import type { Form } from '../src/markdown.ts';
import { maskCodeSpans, translateChecked, unmaskCodeSpans } from '../src/translate.ts';

const SRC = 'Please enter `ts.net` in `Excluded domains` there too.';

function backend(answer: (req: PieceRequest) => string) {
  const seen: PieceRequest[] = [];
  return {
    seen,
    attempts: (form: Form): Array<Form | undefined> => [form, undefined],
    async translate(req: PieceRequest): Promise<Translation> {
      seen.push(req);
      return { text: answer(req), truncated: false, ms: 0, inTokens: 0, outTokens: 0 };
    },
  };
}

test('mask and unmask: each code span gets one name, and a name that the text uses is avoided', () => {
  const m = maskCodeSpans('`a b` and `c` and `a b`', ['`a b`', '`c`', '`a b`']);
  assert.equal(m.text, '`UI_1` and `UI_2` and `UI_1`');
  assert.equal(unmaskCodeSpans('`UI_2`、`UI_1`', m.names), '`c`、`a b`');
  assert.equal(maskCodeSpans('`x` in UI_1', ['`x`']).text, '`UI__1` in UI_1');
  // `UI_1` is not part of `UI_10`.
  const many = maskCodeSpans(Array.from({ length: 10 }, (_, i) => `\`s${i}\``).join(' '), Array.from({ length: 10 }, (_, i) => `\`s${i}\``));
  assert.equal(unmaskCodeSpans('`UI_10` `UI_1`', many.names), '`s9` `s0`');
});

test('a changed code span: the second try sends neutral names and keeps the spans', async () => {
  const b = backend((req) =>
    req.text.includes('`UI_1`') ? 'そちらの`UI_2`にも`UI_1`を入力してください。' : 'そちらの「除外ドメイン」にも `ts.net` を入力してください。',
  );
  const r = await translateChecked(b, { src: SRC, form: 'polite', context: 'c', before: 'b', entries: [] }, ja, 'ja');
  assert.deepEqual(r.hard, []);
  assert.equal(r.out, 'そちらの`Excluded domains`にも`ts.net`を入力してください。');
  assert.equal(b.seen.length, 2);
  assert.equal(b.seen[0].text, SRC);
  assert.equal(b.seen[1].text, 'Please enter `UI_1` in `UI_2` there too.');
});

test('other failures keep the plain second try, and a lost name still fails', async () => {
  // No Japanese in the first result: the second try gets the text unchanged.
  const plain = backend(() => 'Please enter `ts.net` in `Excluded domains` there too, OK.');
  await translateChecked(plain, { src: SRC, form: 'polite', context: 'c', before: '', entries: [] }, ja, 'ja');
  assert.equal(plain.seen[1].text, SRC);
  // The translator drops a name: the check still finds the lost code span.
  const lost = backend((req) => (req.text.includes('`UI_1`') ? '`UI_1`を入力してください。' : '「除外ドメイン」に`ts.net`を入力してください。'));
  const r = await translateChecked(lost, { src: SRC, form: 'polite', context: 'c', before: '', entries: [] }, ja, 'ja');
  assert.deepEqual(r.hard, ['code span lost: `Excluded domains`']);
});

test('a protected Japanese quote stays protected on the masked try', async () => {
  const src = 'Open `Excluded domains` under 「詳細設定」.';
  const b = backend((req) => (req.text.includes('`UI_1`') ? '`「詳細設定」`の下にある`UI_1`を開いてください。' : '`「詳細設定」`の下にある「除外ドメイン」を開いてください。'));
  const r = await translateChecked(b, { src, form: 'polite', context: 'c', before: '', entries: [] }, ja, 'ja');
  assert.equal(b.seen[1].text, 'Open `UI_1` under `「詳細設定」`.');
  assert.deepEqual(r.hard, []);
  assert.equal(r.out, '「詳細設定」の下にある`Excluded domains`を開いてください。');
});
