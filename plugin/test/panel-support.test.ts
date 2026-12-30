// Step 4b: what the worker does for the setup panel: texts in Orca's language, the settings form,
// the server scan and the diagnostics text.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../core/src/config.ts';
import { format, loadStrings, primaryOf, safeLocale, forPlatform } from '../i18n.ts';
import { orcaLabels } from '../panel/orca-labels.ts';
import { applyForm, approvedOrigins, formOf, readRaw, readSettings, remoteOrigin, validate, writeSettings, type SettingsForm } from '../settings-form.ts';
import { diagnosticsText, hideHome, lastLines, scanServers, settingsForReport } from '../support.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

test('i18n: the plugin file, the language part, English as the base, the user file on top', async () => {
  const dataDir = tmp('sr-i18n-');
  const ja = await loadStrings({ pluginRoot: ROOT, dataDir, locale: 'ja' });
  assert.equal(ja.source, 'plugin');
  assert.equal(ja.strings['switch.title'], '切り替え');
  assert.equal((await loadStrings({ pluginRoot: ROOT, dataDir, locale: 'ja-JP' })).strings['switch.title'], '切り替え');
  const en = await loadStrings({ pluginRoot: ROOT, dataDir, locale: 'en-US' });
  assert.equal(en.source, 'english');
  assert.equal(en.strings['switch.title'], 'Switches');

  // The user corrects one text; a text with a lost placeholder is not used.
  mkdirSync(join(dataDir, 'locales'));
  writeFileSync(join(dataDir, 'locales', 'ja.json'), JSON.stringify({ 'switch.title': 'スイッチ', 'tip.failed': '動いていません' }));
  const mine = await loadStrings({ pluginRoot: ROOT, dataDir, locale: 'ja' });
  assert.equal(mine.source, 'user');
  assert.equal(mine.strings['switch.title'], 'スイッチ');
  assert.equal(mine.strings['tip.failed'], '翻訳サービスが動いていません: {reason}');
  assert.equal(format(mine.strings['tip.failed'], { reason: 'x' }), '翻訳サービスが動いていません: x');
  assert.equal(primaryOf('pt-BR'), 'pt');
});

test('i18n: a language without a file is translated once by the translator of the same language', async () => {
  const dataDir = tmp('sr-i18n-');
  const seen: string[][] = [];
  const translate = async (texts: string[]) => {
    seen.push(texts);
    // Keeps the placeholders (sent as code spans) except in one text.
    return texts.map((s) => (s.startsWith('Last error') ? 'Letzter Fehler' : `DE ${s}`));
  };
  // Another target language than Orca's: no translation, English.
  const other = await loadStrings({ pluginRoot: ROOT, dataDir, locale: 'de', coreLanguage: 'ja', translate });
  assert.deepEqual([other.source, seen.length], ['english', 0]);
  const de = await loadStrings({ pluginRoot: ROOT, dataDir, locale: 'de-DE', coreLanguage: 'de', translate });
  assert.equal(de.source, 'translated');
  assert.ok(seen.flat().some((s) => s.includes('`{reason}`')), 'placeholders go as code spans');
  assert.equal(de.strings['tip.failed'], 'DE The translation service does not run: {reason}');
  assert.equal(de.strings['tip.lastError'], 'Last error: {error}', 'a lost placeholder keeps English');
  assert.equal(de.strings['check.translator.sample'], 'The translation works. Claude\'s replies will appear in your language.');
  assert.ok(existsSync(join(dataDir, 'locales', 'de.json')));
  // Next time the kept file is used, no translator needed.
  const again = await loadStrings({ pluginRoot: ROOT, dataDir, locale: 'de' });
  assert.equal(again.source, 'user');
  assert.equal(again.strings['tip.failed'], 'DE The translation service does not run: {reason}');
});

test('i18n (review after step 4): a regional file adds to the language file; only missing texts are translated', async () => {
  const dataDir = tmp('sr-i18n-');
  mkdirSync(join(dataDir, 'locales'));
  writeFileSync(join(dataDir, 'locales', 'pt.json'), JSON.stringify({ 'switch.title': 'Interruptores', 'tip.failed': 'PT {reason}' }));
  writeFileSync(join(dataDir, 'locales', 'pt-br.json'), JSON.stringify({ 'switch.title': 'Chaves' }));
  const br = await loadStrings({ pluginRoot: ROOT, dataDir, locale: 'pt-BR' });
  assert.deepEqual([br.strings['switch.title'], br.strings['tip.failed']], ['Chaves', 'PT {reason}']);
  // A translator translates only the texts that are still English, and the user's texts stay.
  const seen: string[] = [];
  const translate = async (texts: string[]) => {
    seen.push(...texts);
    return texts.map((s) => `PT ${s}`);
  };
  const filled = await loadStrings({ pluginRoot: ROOT, dataDir, locale: 'pt', coreLanguage: 'pt', translate });
  assert.equal(filled.source, 'translated');
  assert.ok(!seen.some((s) => s.startsWith('Switches') || s.startsWith('The translation service does not run')), 'texts of the user are not sent');
  const kept = JSON.parse(readFileSync(join(dataDir, 'locales', 'pt.json'), 'utf8'));
  assert.equal(kept['switch.title'], 'Interruptores');
  assert.equal(kept['help.title'], 'PT Help');
  // Japanese is carried by the plugin: never translated by machine.
  const none: string[] = [];
  await loadStrings({ pluginRoot: ROOT, dataDir: tmp('sr-i18n-'), locale: 'ja', coreLanguage: 'ja', translate: async (t) => (none.push(...t), t) });
  assert.deepEqual(none, []);
});

test('orca labels: the Command path in Orca\'s own words', () => {
  assert.deepEqual(orcaLabels('ja'), { settings: '設定', agents: 'Agent', claude: 'Claude', command: 'コマンド', reset: 'リセット' });
  assert.equal(orcaLabels('pt-BR').command, 'Comando');
  assert.equal(orcaLabels('zh-TW').settings, '設定');
  assert.equal(orcaLabels('zh-CN').settings, '设置');
  assert.equal(orcaLabels('xx').command, 'Command');
});

function settingsWorld(content: unknown) {
  const dataDir = tmp('sr-form-');
  const file = join(dataDir, 'settings.json');
  writeFileSync(file, JSON.stringify(content));
  return { dataDir, file, cfg: loadConfig({ SOLOMONS_RING_DATA: dataDir }) };
}

test('settings form: read, change only the form keys, keep the rest, validate with the core', () => {
  const { dataDir, file, cfg } = settingsWorld({ auth: 'transition', glossary: 'g.txt', backend: { type: 'llama-server', server: 'C:\\x\\llama-server.exe', model: 'C:\\x\\m.gguf', idleMs: 60000 } });
  const form = formOf(readRaw(file), cfg);
  assert.deepEqual(form, { language: 'ja', type: 'llama-server', baseUrl: '', model: '', extraBody: '', server: 'C:\\x\\llama-server.exe', modelFile: 'C:\\x\\m.gguf', draftModel: '', url: '' });

  const next: SettingsForm = { ...form, language: 'de', type: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:9b', extraBody: '{"reasoning_effort":"none"}' };
  const applied = applyForm(readRaw(file), next);
  assert.ok('raw' in applied);
  assert.deepEqual(applied.raw, {
    auth: 'transition',
    glossary: 'g.txt',
    backend: { type: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:9b', extraBody: { reasoning_effort: 'none' } },
    language: 'de',
  });
  assert.deepEqual(validate(applied.raw, file, dataDir), []);
  assert.ok(!existsSync(`${file}.check.json`), 'the check file is removed');
  writeSettings(file, applied.raw);
  assert.deepEqual(formOf(readRaw(file), loadConfig({ SOLOMONS_RING_DATA: dataDir })).extraBody, '{"reasoning_effort":"none"}');

  // Going back to llama-server keeps nothing of openai-compatible.
  const back = applyForm(readRaw(file), { ...next, type: 'llama-server', server: '', modelFile: '' });
  assert.ok('raw' in back);
  assert.deepEqual(back.raw.backend, { type: 'llama-server' });
});

test('settings form: wrong values are refused before anything is written', () => {
  const { dataDir, file, cfg } = settingsWorld({});
  const form = formOf(readRaw(file), cfg);
  assert.deepEqual(applyForm({}, { ...form, type: 'openai-compatible', extraBody: '[1]' }), { error: 'badJson' });
  assert.deepEqual(applyForm({}, { ...form, type: 'openai-compatible', extraBody: '{' }), { error: 'badJson' });
  const noUrl = applyForm({}, { ...form, type: 'openai-compatible', baseUrl: '', model: '' });
  assert.ok('raw' in noUrl);
  const problems = validate(noUrl.raw, file, dataDir);
  assert.ok(problems.some((p) => p.includes('baseUrl')) && problems.some((p) => p.includes('model')), problems.join('; '));
  const badLang = applyForm({}, { ...form, language: 'not a code' });
  assert.ok('raw' in badLang && validate(badLang.raw, file, dataDir).some((p) => p.startsWith('language')));
  const missing = applyForm({}, { ...form, server: join(dataDir, 'nothing.exe') });
  assert.ok('raw' in missing && validate(missing.raw, file, dataDir).some((p) => p.includes('does not exist')));
  assert.equal(readFileSync(file, 'utf8'), '{}', 'the file is unchanged');
});

test('settings form: the origin that text goes to, only for a server outside this PC', () => {
  const f: SettingsForm = { language: 'ja', type: 'openai-compatible', baseUrl: 'http://127.0.0.1:1234/v1', model: 'm', extraBody: '', server: '', modelFile: '', draftModel: '', url: '' };
  assert.equal(remoteOrigin(f), null);
  assert.equal(remoteOrigin({ ...f, baseUrl: 'http://localhost:1234/v1' }), null);
  assert.equal(remoteOrigin({ ...f, baseUrl: 'https://API.example.com/v1' }), 'https://api.example.com');
  assert.equal(remoteOrigin({ ...f, type: 'llama-server', url: 'http://192.168.1.5:8080' }), 'http://192.168.1.5:8080');
});

test('settings form (review after step 4): consent stored as an origin, an unreadable file is never overwritten, a new user gets a proposal', () => {
  const { dataDir, file } = settingsWorld({ remoteAllowed: ['https://old.example.com'] });
  const f: SettingsForm = { language: 'de', type: 'openai-compatible', baseUrl: 'https://api.example.com/v1', model: 'm', extraBody: '', server: '', modelFile: '', draftModel: '', url: '' };
  const applied = applyForm(readRaw(file), f, 'https://api.example.com');
  assert.ok('raw' in applied);
  assert.deepEqual(applied.raw.remoteAllowed, ['https://old.example.com', 'https://api.example.com']);
  assert.deepEqual(validate(applied.raw, file, dataDir), []);
  assert.deepEqual(approvedOrigins(applied.raw), ['https://old.example.com', 'https://api.example.com']);
  assert.ok(!readdirSync(dataDir).some((n) => n.includes('check')), 'validated in memory, no temporary file');

  writeFileSync(file, '{ "language": "ja", broken');
  const r = readSettings(file);
  assert.ok('unreadable' in r);

  const fresh = tmp('sr-fresh-');
  const cfg = loadConfig({ SOLOMONS_RING_DATA: fresh });
  const proposal = formOf(readRaw(join(fresh, 'settings.json')), cfg, 'de');
  assert.deepEqual([proposal.type, proposal.language], ['openai-compatible', 'de']);
  // writeSettings makes the folder when it is missing.
  writeSettings(join(fresh, 'sub', 'settings.json'), { language: 'de' });
  assert.equal(readRaw(join(fresh, 'sub', 'settings.json')).language, 'de');
});

test('diagnostics (review after step 4): settings from an allowlist, no secrets', () => {
  const text = settingsForReport(
    JSON.stringify({
      language: 'de',
      apiKey: 'sk-secret-1',
      backend: { type: 'openai-compatible', baseUrl: 'https://api.example.com/v1', model: 'm', extraBody: { api_key: 'sk-secret-2', reasoning_effort: 'none' }, token: 'sk-secret-3' },
    }),
  );
  assert.doesNotMatch(text, /sk-secret/);
  assert.match(text, /"language": "de"/);
  assert.match(text, /fields: api_key, reasoning_effort/);
  assert.match(text, /apiKey/);
  assert.match(text, /backend\.token/);
  assert.equal(settingsForReport('{ nope'), '(the settings file is not valid JSON)');
});

test('diagnostics (step 5c): the home folder with the user name is hidden in every form', () => {
  const home = 'C:' + '\\Users\\Alice'; // synthetic; privacy-check: allow
  const text = `a ${home}\\x b ${home.replace(/\\/g, '/')}/y c ${JSON.stringify(home + '\\z')} d c:\\users\\alice\\w`; // privacy-check: allow
  const out = hideHome(text, home, '%USERPROFILE%');
  assert.equal(hideHome('see /home/alice/x', '/home/alice', '~'), 'see ~/x'); // synthetic; privacy-check: allow
  assert.doesNotMatch(out, /alice/i);
  assert.equal(out.match(/%USERPROFILE%/g)?.length, 4);
});

test('strings (review after step 4): a locale that is not a tag never reaches a file name', async () => {
  const root = tmp('sr-trav-');
  mkdirSync(join(root, 'plugin', 'locales'), { recursive: true });
  writeFileSync(join(root, 'plugin', 'locales', 'en.json'), JSON.stringify({ a: 'A' }));
  writeFileSync(join(root, 'secret.json'), JSON.stringify({ a: 'SECRET' }));
  assert.equal(safeLocale('../../secret'), 'en');
  assert.equal(safeLocale('pt-BR'), 'pt-BR');
  const l = await loadStrings({ pluginRoot: root, dataDir: join(root, 'data'), locale: '../../secret' });
  assert.deepEqual([l.strings.a, l.source], ['A', 'english']);
});

test('scan: the servers that answer /models, with their models', async () => {
  const fakeFetch = (async (url: string) => {
    if (url.startsWith('http://127.0.0.1:11434/')) return new Response(JSON.stringify({ data: [{ id: 'qwen3.5:9b' }, { id: 'gemma4:e4b' }] }));
    if (url.startsWith('http://127.0.0.1:1234/')) return new Response('nope', { status: 500 });
    throw new Error('refused');
  }) as typeof fetch;
  const found = await scanServers(fakeFetch);
  assert.deepEqual(found, [{ name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', models: ['qwen3.5:9b', 'gemma4:e4b'] }]);
});

test('diagnostics: versions, settings, health and the last log lines', () => {
  const dataDir = tmp('sr-diag-');
  writeFileSync(join(dataDir, 'settings.json'), '{"language":"ja"}');
  writeFileSync(join(dataDir, 'core.log'), Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n'));
  const text = diagnosticsText({
    pluginVersion: '0.3.0',
    hostApi: '1.10',
    coreVersion: '0.11.1',
    relayCopy: { path: 'C:\\bin\\solomons-ring-relay.exe', version: '0.6.1', install: 'current' },
    health: { version: '0.11.1' },
    pluginState: { paused: false },
    settingsFile: join(dataDir, 'settings.json'),
    dataDir,
  });
  assert.match(text, /plugin 0\.3\.0, Orca host API 1\.10, core carried 0\.11\.1, relay copy 0\.6\.1 \(current\)/);
  assert.match(text, /"language": "ja"/);
  assert.match(text, /line 49/);
  assert.doesNotMatch(text, /line 9\n/);
  assert.match(text, /no file .*relay\.log/);
});

test('scan: a redirect of a local server is not followed', async () => {
  const seen: unknown[] = [];
  await scanServers((async (_url: string, init: RequestInit) => {
    seen.push(init.redirect);
    throw new TypeError('redirect');
  }) as unknown as typeof fetch);
  assert.ok(seen.length > 0 && seen.every((r) => r === 'error'));
});

test('diagnostics: the end of a large log, filled up from the part that was put aside', () => {
  const log = join(tmp('sr-tail-'), 'core.log');
  assert.equal(lastLines(log, 3), `(no file ${log})`);
  writeFileSync(log, Array.from({ length: 50_000 }, (_, i) => `line ${i}`).join('\n'));
  assert.equal(lastLines(log, 3), 'line 49997\nline 49998\nline 49999');
  writeFileSync(`${log}.1`, 'old 1\nold 2\n');
  writeFileSync(log, 'new 1\n');
  assert.equal(lastLines(log, 2), 'old 2\nnew 1');
});

test('strings: folders are named as on this system', () => {
  const s = { a: 'Delete %LOCALAPPDATA%\\solomons-ring; shown as %USERPROFILE%.' };
  assert.deepEqual(forPlatform(s, 'win32'), s);
  assert.deepEqual(forPlatform(s, 'darwin'), { a: 'Delete ~/.local/share/solomons-ring; shown as ~.' });
});
