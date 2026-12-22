// Language profiles (step 1c): `ja` keeps the tested rules; every other language gets `generic`,
// which has only the checks that are safe for any language. German is the Latin-script test case.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Backend, PieceRequest, Translation } from '../src/backends/backend.ts';
import { buildMessages } from '../src/backends/openai-compatible.ts';
import { buildPrompt } from '../src/backends/plamo-prompt.ts';
import { Store } from '../src/cache.ts';
import { check, protect } from '../src/checks.ts';
import { CORE_DIR, loadConfig } from '../src/config.ts';
import { outputPathFor, summary, translateDocument } from '../src/doc.ts';
import { glossaryFor } from '../src/glossary.ts';
import { languageName, profileFor } from '../src/languages/index.ts';
import { ja } from '../src/languages/ja.ts';
import { parse, render } from '../src/markdown.ts';
import { Engine } from '../src/translate.ts';

/** Base settings from an empty data folder: the tests never read the user's settings.json. */
const config = loadConfig({ SOLOMONS_RING_DATA: mkdtempSync(join(tmpdir(), 'sr-base-')) });

const de = profileFor('de');

test('languages: profiles and names', () => {
  assert.equal(profileFor('ja'), ja);
  assert.equal(profileFor('JA'), ja);
  assert.deepEqual([de.code, de.name, de.tested, de.joiner, de.untranslatedMark, de.foldLabel], ['de', 'German', false, ' ', '[not translated] ', 'Original (English)']);
  assert.equal(profileFor('pt-BR').name, 'Brazilian Portuguese');
  assert.equal(profileFor('xx').name, 'xx');
  assert.equal(languageName('ko'), 'Korean');
  assert.ok(de.chatContext.includes('Translate into natural German.'));
  assert.ok(!/Japan/.test(de.chatContext + de.docContext));
  // The Japanese context sentences are unchanged, so the cache keys of the user's chats stay valid.
  assert.ok(ja.chatContext.startsWith('A chat reply from an AI coding assistant to a software developer in Japan. '));
});

test('config: the language setting and the glossary of the language', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-cfg-'));
  writeFileSync(join(dir, 'de.json'), JSON.stringify({ language: 'DE' }));
  const c = loadConfig({ SOLOMONS_RING_DATA: dir, SOLOMONS_RING_SETTINGS: join(dir, 'de.json') });
  assert.deepEqual([c.language, c.settingsProblems], ['de', []]);
  assert.equal(c.commonGlossary, join(CORE_DIR, 'languages', 'de', 'glossary.txt'));
  assert.equal(loadConfig({ SOLOMONS_RING_DATA: dir }).commonGlossary, join(CORE_DIR, 'languages', 'ja', 'glossary.txt'));
  writeFileSync(join(dir, 'bad.json'), JSON.stringify({ language: 'Japanese!' }));
  const bad = loadConfig({ SOLOMONS_RING_DATA: dir, SOLOMONS_RING_SETTINGS: join(dir, 'bad.json') });
  assert.equal(bad.language, 'ja');
  assert.match(bad.settingsProblems[0], /^language: "Japanese!" is not a language code/);
  assert.equal(loadConfig({ SOLOMONS_RING_DATA: dir, SOLOMONS_RING_LANGUAGE: 'ko' }).language, 'ko');
});

test('glossary: the common file of Japanese exists; a project file per language wins over glossary.txt', () => {
  const common = glossaryFor(join(CORE_DIR, 'languages', 'ja', 'glossary.txt'), undefined, 'ja');
  assert.ok(common.entries.some((e) => e.en === 'session' && e.target === 'セッション'));
  const dir = mkdtempSync(join(tmpdir(), 'sr-gl-'));
  mkdirSync(join(dir, '.solomons-ring'));
  writeFileSync(join(dir, '.solomons-ring', 'glossary.txt'), 'session = セッション\n');
  writeFileSync(join(dir, '.solomons-ring', 'glossary.de.txt'), 'session = Sitzung\n');
  const missing = join(dir, 'none.txt');
  assert.deepEqual(glossaryFor(missing, dir, 'de').entries, [{ en: 'session', target: 'Sitzung' }]);
  assert.deepEqual(glossaryFor(missing, dir, 'ja').entries, [{ en: 'session', target: 'セッション' }]);
});

test('generic: only the safe checks', () => {
  assert.deepEqual(check('Run `npm test` now.', 'Führe jetzt `npm test` aus.', [], false, de), { hard: [], soft: [] });
  assert.deepEqual(check('Run `npm test` now.', 'Führe es jetzt aus.', [], false, de).hard, ['code span lost: `npm test`']);
  assert.deepEqual(check('Hello.', '', [], true, de).hard, ['stopped at the token limit', 'empty result']);
  // No "no German in the result" check: a result in English or Japanese passes.
  assert.deepEqual(check('Hello world.', 'Hello world.', [], false, de).hard, []);
  assert.deepEqual(check('Keep 作業中 here.', 'Behalte hier.', [], false, de).hard, []);
  // Japanese terms are protected only for Japanese.
  assert.deepEqual(protect('Keep 作業中 here.', de), { text: 'Keep 作業中 here.', spans: [] });
  assert.deepEqual(protect('Keep 作業中 here.', ja).spans, ['作業中']);
  // The glossary and the numbers stay soft checks.
  assert.deepEqual(check('The session took 3 s.', 'Die Sitzung dauerte s.', [{ en: 'session', target: 'Sitzung' }], false, de).soft, ['number: 3']);
});

test('generic: Markdown labels keep Latin punctuation', () => {
  const out = render(parse('**Next:** Body.\n\n**Output**: the text.\n\n| **Title.** Cell. |', de.labelPunct), (s) => `<${s.src}>`);
  assert.equal(out, '**<Next>:** <Body.>\n\n**<Output>**: <the text.>\n\n| **<Title>.** <Cell.> |');
  const outJa = render(parse('**Next:** Body.', ja.labelPunct), (s) => `<${s.src}>`);
  assert.equal(outJa, '**<Next>：** <Body.>');
});

test('prompts: the target language reaches the PLaMo prompt and the chat prompt', () => {
  assert.ok(buildPrompt('en', 'de', 'Hi.', 'c', [{ en: 'session', target: 'Sitzung' }]).includes('<|plamo:item|>Sitzung<|plamo:tag|>input<|plamo:key|>lang<|plamo:val|>en<|plamo:msg|>Hi.<|plamo:tag|>output<|plamo:key|>lang<|plamo:val|>de<|plamo:msg|>'));
  const req: PieceRequest = { text: 'Hi.', from: 'en', to: 'de', context: de.chatContext, glossary: [], maxTokens: 50 };
  assert.match(buildMessages(req)[0].content, /^You translate text from English into German\./);
});

/** A back end that "translates" into German by a prefix. */
function fakeDe(calls: string[] = []): Backend & { calls: string[]; requests: PieceRequest[] } {
  const requests: PieceRequest[] = [];
  return {
    calls,
    requests,
    cacheId: 'fake|de|1',
    maxConcurrency: 1,
    remote: false,
    attempts: (f) => [f, undefined],
    warm() {},
    status: () => ({}),
    async stop() {},
    stopSync() {},
    async translate(req): Promise<Translation> {
      requests.push(req);
      calls.push(req.text);
      if (req.text.includes('FAIL')) return { text: 'kaputt', truncated: false };
      return { text: `DE:${req.text}`, truncated: false };
    },
  };
}

test('engine (generic): German target, no skipping, sentences joined with a space, the German mark', async () => {
  const t = fakeDe();
  const cfg = { ...config, language: 'de', commonGlossary: join(tmpdir(), 'missing-glossary.txt'), userGlossary: join(tmpdir(), 'missing-glossary.txt'), maxPieceChars: 40 };
  const e = new Engine(cfg, new Store(':memory:'), t, () => {});
  const r = await e.translate({ text: '# Title\n\nこれは Orca の日本語の文です。\n\nFirst sentence here. Second sentence here. Third one.\n\nA FAIL `case`.' });
  // Text in Japanese is not "already German": it goes to the translator too.
  assert.equal(r.skipped, 0);
  // The long paragraph is two pieces (40 characters at most), joined with a space.
  assert.equal(
    r.text,
    '# DE:Title\n\nDE:これは Orca の日本語の文です。\n\nDE:First sentence here. DE:Second sentence here. Third one.\n\n[not translated] A FAIL `case`.',
  );
  assert.equal(r.status, 'partial');
  assert.deepEqual([t.requests[0].to, t.requests[0].context], ['de', de.chatContext]);
  // `kaputt` lost the code span: a hard failure, so one retry with a neutral name in place of the
  // code span (core 0.17.1), then the mark.
  const tries = t.calls.filter((c) => c.includes('FAIL'));
  assert.deepEqual(tries, ['A FAIL `case`.', 'A FAIL `UI_1`.']);
});

test('engine: the Japanese profile is the one of the default settings', async () => {
  const t = fakeDe();
  const e = new Engine({ ...config, commonGlossary: join(tmpdir(), 'missing-glossary.txt'), userGlossary: join(tmpdir(), 'missing-glossary.txt') }, new Store(':memory:'), t, () => {});
  const r = await e.translate({ text: 'これは Orca の日本語の文です。' });
  assert.equal(r.status, 'skipped');
  assert.equal(r.skipped, 1);
  assert.equal(t.requests.length, 0);
});

test('doc (generic): name.de.md, the German copy is recognised, marks are counted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-doc-'));
  const src = join(dir, 'plan.md');
  writeFileSync(src, '# Plan\n\nOne.\n\nTwo.\n');
  assert.equal(outputPathFor(src, 'de'), join(dir, 'plan.de.md'));
  const r = await translateDocument(src, async (text) => ({ text: text === 'Two.' ? '[not translated] Two.' : `DE:${text}`, status: text === 'Two.' ? 'partial' : 'ok' }), de);
  assert.deepEqual([r.translated, r.untranslatedMarks, r.status], [3, 1, 'partial']);
  assert.match(readFileSync(join(dir, 'plan.de.md'), 'utf8'), /\nDE:# Plan\n\nDE:One\.\n\n\[not translated\] Two\.\n$/);
  assert.match(summary(r, de), /1 block\(s\) stayed English with the mark \[not translated\]/);
  await assert.rejects(translateDocument(join(dir, 'plan.de.md'), async (t) => ({ text: t, status: 'ok' }), de), /already a German copy/);
});
