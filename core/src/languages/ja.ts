// The Japanese profile: the rules that were tested with real replies in phase 1.

import type { LanguageProfile } from './profile.ts';

const JA_CHAR = /[぀-ヿ㐀-䶿一-鿿ｦ-ﾟ々〆ー]/g;
const ASCII_WORD_CHAR = /[A-Za-z]/g;
const CODE_SPAN = /`[^`\n]+`/g;
/** Japanese text with its quotes and brackets: 「使っていた時間」, 設定 → 見た目. */
const JA_SPAN = /[぀-ヿ㐀-䶿一-鿿々〆ー「」『』（）・]+/g;

export function hasJapanese(text: string): boolean {
  return /[぀-ヿ㐀-䶿一-鿿]/.test(text);
}

/** Text that is mainly Japanese already. Code spans do not count. */
export function isMostlyJapanese(text: string): boolean {
  const t = text.replace(/`[^`]*`/g, '');
  const ja = t.match(JA_CHAR)?.length ?? 0;
  const latin = t.match(ASCII_WORD_CHAR)?.length ?? 0;
  // A kanji or kana carries about as much as two or three Latin letters.
  return ja > 0 && ja * 2 >= latin;
}

/** The Japanese spans of a text outside code spans: at least two characters, with kana or kanji. */
export function japaneseSpans(text: string): string[] {
  const plain = text.replace(CODE_SPAN, ' ');
  return (plain.match(JA_SPAN) ?? []).filter((span) => span.length >= 2 && /[぀-ヿ㐀-鿿]/.test(span));
}

export const ja: LanguageProfile = {
  code: 'ja',
  name: 'Japanese',
  tested: true,
  isMostlyTarget: isMostlyJapanese,
  hasTarget: hasJapanese,
  keptSpans: japaneseSpans,
  // Japanese has no spaces between sentences.
  joiner: '',
  labelPunct: { '.': '。', ':': '：', space: '' },
  // A heading or a label has no final 。.
  finishPlain: (text) => text.replace(/。$/, ''),
  untranslatedMark: '〔未訳〕',
  foldLabel: '原文 (English)',
  chatContext:
    'A chat reply from an AI coding assistant to a software developer in Japan. ' +
    "In the reply, 'I' is the assistant and 'you' is the developer. " +
    'Translate into natural Japanese. Keep text inside backticks, file paths, URLs, identifiers, numbers and product names exactly as they are.',
  docContext:
    'A technical document (a plan, a report or a handover note) written in English by an AI coding assistant for a software developer in Japan. ' +
    'Translate into natural Japanese. Keep text inside backticks, file paths, URLs, identifiers, numbers and product names exactly as they are.',
};
