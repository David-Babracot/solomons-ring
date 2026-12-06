// The profile for a language code. A code without its own profile gets the generic one.

import { generic } from './generic.ts';
import { ja } from './ja.ts';
import type { LanguageProfile } from './profile.ts';

export type { LanguageProfile } from './profile.ts';

const PROFILES: Record<string, LanguageProfile> = { ja };

/** English names of common languages, for prompts. Other codes are used as they are. */
const NAMES: Record<string, string> = {
  en: 'English',
  ja: 'Japanese',
  ko: 'Korean',
  zh: 'Chinese',
  'zh-hans': 'Simplified Chinese',
  'zh-hant': 'Traditional Chinese',
  es: 'Spanish',
  pt: 'Portuguese',
  'pt-br': 'Brazilian Portuguese',
  fr: 'French',
  de: 'German',
  it: 'Italian',
  nl: 'Dutch',
  pl: 'Polish',
  ru: 'Russian',
  uk: 'Ukrainian',
  tr: 'Turkish',
  vi: 'Vietnamese',
  th: 'Thai',
  id: 'Indonesian',
  hi: 'Hindi',
  ar: 'Arabic',
};

/** A language code: two or three letters, optionally with parts such as `-hans` or `-BR`. */
export const LANGUAGE_CODE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;

/** The languages with a known English name, for the setup panel's picker (any code still works). */
export function knownLanguages(): { code: string; name: string }[] {
  return Object.entries(NAMES)
    .filter(([code]) => code !== 'en')
    .map(([code, name]) => ({ code, name }));
}

export function languageName(code: string): string {
  return NAMES[code.toLowerCase()] ?? code;
}

const cache = new Map<string, LanguageProfile>();

export function profileFor(code: string): LanguageProfile {
  const key = code.toLowerCase();
  let p = PROFILES[key] ?? cache.get(key);
  if (!p) {
    p = generic(key, languageName(key));
    cache.set(key, p);
  }
  return p;
}
