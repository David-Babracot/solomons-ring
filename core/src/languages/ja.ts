// The Japanese profile: the rules that were tested with real replies in phase 1.

import type { LanguageProfile } from './profile.ts';

const JA_CHAR = /[぀-ヿ㐀-䶿一-鿿ｦ-ﾟ々〆ー]/g;
const ASCII_WORD_CHAR = /[A-Za-z]/g;
const CODE_SPAN = /`[^`\n]+`/g;
/**
 * Japanese text with its quotes and brackets: 「使っていた時間」, 設定 → 見た目. A closed quote is one
 * unit with everything in it: 「言い直すと、その場で図も直る」 was split at 「、」 and then rewritten by
 * the translator, so the check failed and the block stayed English (2026-12-15).
 */
const JA_SPAN = /(?:「[^「」`\n]*」|『[^『』`\n]*』|[぀-ヿ㐀-䶿一-鿿々〆ー「」『』（）・])+/g;
/** Words that show that a text is an English sentence or phrase, not a list of names. */
const ENGLISH_GLUE = /(?<![\w./@-])(?:the|an?|is|are|was|were|be|has|have|in|on|of|to|with|for|and|or|not|under|from|by|that|this|its|it|says?|stays?)(?![\w/@-])/i;
const LOWER_WORD = /(?<![\w./@-])[a-z]{2,}(?![\w/@-])/g;

export function hasJapanese(text: string): boolean {
  return /[぀-ヿ㐀-䶿一-鿿]/.test(text);
}

/**
 * An English sentence around Japanese quotes or names: 'The first block says 「…」.' Outside the
 * quotes it has English words but no hiragana, which every Japanese sentence has.
 */
function isEnglishFrame(text: string): boolean {
  const frame = text.replace(/「[^「」]*」|『[^『』]*』/g, ' ');
  return !/[ぁ-ゖ]/.test(frame) && ENGLISH_GLUE.test(frame) && (frame.match(LOWER_WORD)?.length ?? 0) >= 3;
}

/** Small English words, in lower case only: the `A` of 「A案」 and `OR` of 「OR 検索」 show no English phrase. */
const SMALL_WORD = '(?<![\\w./@-])(?:the|an?|in|on|at|of|to|with|for|and|or|not|under|from|by|per|than|between)(?![\\w/@-])';
const SMALL_WORD_ANYWHERE = new RegExp(SMALL_WORD);
/**
 * An English beginning up to the first Japanese character: 'Sales of さくら支店', 'Sales of 「北店」',
 * 'For 大阪支店'. Not when a Japanese particle follows: 'Sign in の手順' is Japanese.
 */
const ENGLISH_START = new RegExp(
  `^(?:[^぀-ヿ㐀-䶿一-鿿「『“"]*${SMALL_WORD}|(?:For|From|In|At|On|By|With|To|Of|Per|Between|Under))\\s*[(（「『]?(?![のをにがはでとへも](?:(?![ぁ-ゖ])|あと|あいだ|とき|ため|ほう|よう|まま|たび|こと|もの|うち|ところ))(?!(?:して|する|した|され|でき|しな|しま|せず))[぀-ヿ㐀-䶿一-鿿]`,
);
/** English words, then a colon or a bracket: 'Unit: 万円', 'Branch Name: 大阪支店', 'Q1 Cost (万円)'. Not `GitHub:` or `macOS（…）`. */
const ENGLISH_LABEL = /^(?:[A-Z]+\d*\s)?[A-Za-z][a-z]+(?: [A-Za-z][a-z]+)*\s*[:：(（]/;
/** Names that often stand before a Japanese text: 「Claude: 設定画面」. */
const PRODUCT = /^(?:Python|Rust|Node|Java|JavaScript|TypeScript|Go|Swift|Kotlin|Ruby|Git|GitHub|GitLab|Gemini|ChatGPT|OpenAI|Anthropic|iPhone|iPad|Mac|Figma|Zoom|Discord|React|Vue|Xcode|Homebrew|Firefox|Obsidian|Electron|Bun|Claude|Codex|Orca|Windows|Linux|Android|Chrome|Safari|Edge|Excel|Word|Teams|Slack|Notion|Docker|Google|Microsoft|Apple)(?![A-Za-z])/;
/** An English term as the beginning of a Japanese one: 「Out of Memory エラー」. */
const TERM = /^[A-Za-z][\w ./'-]*[A-Za-z0-9]\s*(?:エラー|例外|警告|問題|攻撃|画面|設定|機能|モード|ボタン|処理|検索|方式|形式|テスト|ツール|状態|対応)(?:[（(].*[)）])?$/;
/** Hiragana that a sentence has, not a name such as さくら支店. */
const SENTENCE = /[をはがにでのとも]|です|ます|した|。/;

/** A label without the marks for bold or italic text around it. */
const plainLabel = (text: string) => text.replace(/\*\*/g, '').trim().replace(/^([*_])(.*)\1$/s, '$2').trim();

/**
 * A short English heading, label or table cell with Japanese names or units in it: 'Sales of 北店
 * (万円)'. Counting letters took it as Japanese, and it stayed English without a mark (2026-12-30).
 * With hiragana (さくら支店) only an English beginning counts, because a Japanese sentence may hold
 * an English phrase. A product name before a Japanese text is no English label.
 */
function isEnglishLabel(text: string): boolean {
  const t = plainLabel(text);
  if (ENGLISH_START.test(t)) return true;
  const label = ENGLISH_LABEL.exec(t);
  if (label && !PRODUCT.test(t) && !SENTENCE.test(t.slice(label[0].length))) return true;
  const frame = t.replace(/「[^「」]*」|『[^『』]*』|“[^“”]*”|"[^"]*"/g, ' ');
  return !/[ぁ-ゖ]/.test(frame) && SMALL_WORD_ANYWHERE.test(frame);
}

/** Text that is mainly Japanese already. Code spans do not count. */
export function isMostlyJapanese(text: string): boolean {
  const t = text.replace(/`[^`]*`/g, '');
  // Before core 0.15.0 such a sentence was skipped when its quotes were long, and it stayed
  // English without a mark.
  const label = plainLabel(t);
  if (TERM.test(label) && !ENGLISH_START.test(label)) return true;
  if (isEnglishFrame(t) || isEnglishLabel(t)) return false;
  const ja = t.match(JA_CHAR)?.length ?? 0;
  const latin = t.match(ASCII_WORD_CHAR)?.length ?? 0;
  // A kanji or kana carries about as much as two or three Latin letters.
  return ja > 0 && ja * 2 >= latin;
}

/** The Japanese spans of a text outside code spans: at least two characters, with kana or kanji. */
export function japaneseSpans(text: string): string[] {
  // A line break, so that a quote around a code span is not taken as one unit: the code span is
  // protected by its own backticks, and the quote's text would not be found in the result.
  const plain = text.replace(CODE_SPAN, '\n');
  return (plain.match(JA_SPAN) ?? []).filter((span) => span.length >= 2 && /[぀-ヿ㐀-鿿]/.test(span));
}

const squash = (text: string) => text.replace(/[\s.,:;。、，：；]/g, '');

/**
 * Two errors that looked like good results (analysis of 2026-12-15):
 * - an English sentence that comes back unchanged. Names and lists of names may stay;
 * - a dollar amount that became yen ("$2,700" → 「2,700円」).
 */
export function japaneseProblems(src: string, out: string): string[] {
  const problems: string[] = [];
  const plain = src.replace(CODE_SPAN, ' ');
  if (squash(src) === squash(out) && ENGLISH_GLUE.test(plain) && (plain.match(LOWER_WORD)?.length ?? 0) >= 3) {
    problems.push('sentence left in English');
  }
  const flat = (text: string) => text.replace(/[\s,，]/g, '').replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0));
  const from = flat(plain);
  const to = flat(out.replace(CODE_SPAN, ' '));
  const srcHasYen = /円|[¥￥]|\byen\b|\bJPY\b/i.test(plain);
  for (const m of plain.matchAll(/\$\s?(\d+(?:,\d{3})*(?:\.\d+)?)/g)) {
    const value = m[1].replace(/,/g, '');
    const asYen = new RegExp(`(?<![\\d.])${value.replace('.', '\\.')}円`);
    const lost = !srcHasYen && to.includes('円') && !/[$＄]|ドル|USD/.test(to);
    if ((asYen.test(to) && !asYen.test(from)) || lost) problems.push(`currency changed: $${m[1]}`);
  }
  return problems;
}

export const ja: LanguageProfile = {
  code: 'ja',
  name: 'Japanese',
  tested: true,
  isMostlyTarget: isMostlyJapanese,
  hasTarget: hasJapanese,
  keptSpans: japaneseSpans,
  problems: japaneseProblems,
  englishNumbers: true,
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
