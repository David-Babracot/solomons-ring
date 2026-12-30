// Texts of the setup panel and the status bar in Orca's UI language (PLAN-plugin.md section 19,
// decision 1). Order: English as the base; the plugin's file for the language
// (`plugin/locales/<code>.json`); the user's file in the data folder (`locales/<code>.json`), which
// may add a language or correct single texts. A language without either file is translated once
// from English by the user's own translator, when the translator's target language is the same
// language, and kept as the user's file; until then the texts stay English.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type Strings = Record<string, string>;

export interface LoadedStrings {
  strings: Strings;
  /** Where the texts of this language come from. */
  source: 'english' | 'plugin' | 'user' | 'translated';
  /** The user's file for this language (also where a translated file is kept). */
  userFile: string;
}

/** Fills `{name}` with `vars.name`; an unknown name stays as it is. */
export function format(text: string, vars: Record<string, string | number> = {}): string {
  return text.replace(/\{(\w+)\}/g, (all, name: string) => (name in vars ? String(vars[name]) : all));
}

/**
 * A locale tag such as `ja`, `pt-BR` or `zh_Hant`. The tag becomes part of a file name, so
 * anything else (`..`, slashes) is refused and counts as English (review after step 4).
 */
export const LOCALE_TAG = /^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$/;

/** The locale if it is a valid tag, else `en`. */
export function safeLocale(locale: unknown): string {
  return typeof locale === 'string' && LOCALE_TAG.test(locale) ? locale : 'en';
}

/** The language part of a locale tag, lower case (`pt-BR` → `pt`). */
export function primaryOf(locale: string): string {
  return locale.trim().toLowerCase().split(/[-_]/)[0] || 'en';
}

const placeholders = (s: string) => [...s.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort().join(' ');

function readStrings(file: string): Strings | undefined {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
    const out: Strings = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' && !k.startsWith('_')) out[k] = v;
    return out;
  } catch {
    return undefined;
  }
}

/** Only texts whose placeholders match the English text are used (a translation may lose one). */
function overlay(base: Strings, extra: Strings | undefined): Strings {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (k in base && v.trim() !== '' && placeholders(v) === placeholders(base[k])) out[k] = v;
  }
  return out;
}

/** The file names to look for: the exact tag, then the language part (`pt-br`, then `pt`). */
function candidates(locale: string): string[] {
  const tag = locale.trim().toLowerCase().replace(/_/g, '-');
  const primary = primaryOf(locale);
  return tag && tag !== primary ? [tag, primary] : [primary];
}

export interface StringsOptions {
  pluginRoot: string;
  dataDir: string;
  locale: string;
  /** The target language of the core (`ja`, `de`, ...), when the core runs. */
  coreLanguage?: string;
  /**
   * Translates English texts with the user's translator; null for a text that stayed English.
   * The worker passes it only for a translator on this PC (a paid cloud service is never used
   * just to translate the panel; review after step 4).
   */
  translate?: (texts: string[]) => Promise<(string | null)[]>;
}

/** Texts that must stay English: the sample sentence is what the translator test translates. */
const KEEP_ENGLISH = new Set(['check.translator.sample']);

/** The texts name folders as on Windows; on another system they get the names of that system. */
export function forPlatform(strings: Strings, platform: NodeJS.Platform = process.platform): Strings {
  if (platform === 'win32') return strings;
  const local = (s: string) => s.replaceAll('%LOCALAPPDATA%\\solomons-ring', '~/.local/share/solomons-ring').replaceAll('%USERPROFILE%', '~');
  return Object.fromEntries(Object.entries(strings).map(([k, v]) => [k, local(v)]));
}

export async function loadStrings(o: StringsOptions): Promise<LoadedStrings> {
  const loaded = await loadTexts(o);
  return { ...loaded, strings: forPlatform(loaded.strings) };
}

async function loadTexts(o: StringsOptions): Promise<LoadedStrings> {
  const english = readStrings(join(o.pluginRoot, 'plugin', 'locales', 'en.json')) ?? {};
  const locale = safeLocale(o.locale);
  const primary = primaryOf(locale);
  const userDir = join(o.dataDir, 'locales');
  // Layers (review after step 4): English, then the language (`pt`), then the region (`pt-br`);
  // in each, the plugin's file and then the user's file. A regional file of a few texts no
  // longer hides the language's file.
  let strings = english;
  let source: LoadedStrings['source'] = 'english';
  for (const name of [...candidates(locale)].reverse()) {
    if (name === 'en') continue;
    const own = readStrings(join(o.pluginRoot, 'plugin', 'locales', `${name}.json`));
    const user = readStrings(join(userDir, `${name}.json`));
    if (own) {
      strings = overlay(strings, own);
      if (source === 'english') source = 'plugin';
    }
    if (user) {
      strings = overlay(strings, user);
      source = 'user';
    }
  }
  const userFile = join(userDir, `${primary}.json`);
  // Texts that are still English (a new language, or texts added by an update) are translated
  // once by the user's translator, when it translates into this language.
  // A language that the plugin carries is not translated by machine (its file is reviewed).
  const missing = Object.keys(english).filter((k) => !KEEP_ENGLISH.has(k) && strings[k] === english[k]);
  if (primary === 'en' || missing.length === 0 || source === 'plugin') return { strings, source, userFile };
  if (o.translate && o.coreLanguage && primaryOf(o.coreLanguage) === primary) {
    const keys = missing;
    // Placeholders go as code spans, which translators copy exactly.
    const guarded = keys.map((k) => english[k].replace(/\{(\w+)\}/g, '`{$1}`'));
    const done: Strings = {};
    for (let i = 0; i < keys.length; i += 40) {
      const answers = await o.translate(guarded.slice(i, i + 40));
      answers.forEach((t, j) => {
        if (t) done[keys[i + j]] = t.replace(/`(\{\w+\})`/g, '$1');
      });
    }
    const merged = overlay(strings, done);
    const translated = Object.keys(done).filter((k) => merged[k] === done[k]).length;
    if (translated > 0) {
      try {
        mkdirSync(userDir, { recursive: true });
        // The user's file keeps its own texts and gets the new ones.
        const kept: Record<string, string> = { _source: `translated from English by the user's translator; edit freely`, ...(readStrings(userFile) ?? {}) };
        for (const k of Object.keys(done)) if (merged[k] === done[k]) kept[k] = done[k];
        const tmp = `${userFile}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(kept, null, 2)}\n`, 'utf8');
        renameSync(tmp, userFile);
      } catch {
        // Not kept: translated again next time.
      }
      return { strings: merged, source: 'translated', userFile };
    }
  }
  return { strings, source, userFile };
}

/** A translator through the core's `/translate/items`, for `loadStrings`. */
export function coreTranslator(post: (path: string, body: unknown, timeoutMs: number) => Promise<{ status: number; json: any }>) {
  return async (texts: string[]): Promise<(string | null)[]> => {
    const r = await post('/translate/items', { items: texts, session: 'setup-panel', deadline_ms: 120_000 }, 130_000);
    const items = r.status === 200 && Array.isArray(r.json?.items) ? r.json.items : [];
    return texts.map((_, i) => (items[i]?.translated ? String(items[i].text) : null));
  };
}
