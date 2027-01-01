// Checks after each translation (HANDOVER.md 8.4). A hard failure makes the core translate
// once more and then show the English text. A soft failure is only counted. The checks that
// depend on the target language come from its profile.

import type { Entry } from './glossary.ts';
import type { LanguageProfile } from './languages/profile.ts';

export interface CheckResult {
  hard: string[];
  soft: string[];
}

const CODE_SPAN = /`[^`\n]+`/g;
/** Words that change the digits: PLaMo rightly writes "75.5 million" as 「7,550万」. "5m" is five minutes, "5M" and "$5m" are not. */
const SCALE = '(?:(?:million|billion|thousand|trillion|bn|[kK])(?![A-Za-z])|M(?![A-Za-z]))';
const SCALE_WORD = new RegExp(`^\\s*${SCALE}`);
/** "2 to 3 million": the first number gets its scale word after the second one. */
const RANGE_SCALE = new RegExp(`^\\s*(?:to|and|or|[-–—~〜])\\s*[$€£¥]?\\d[\\d.,]*\\s*${SCALE}`);
/** Code spans, link targets and URLs: their digits are no numbers of the text. */
const NOT_PROSE = /`[^`\n]+`|\]\([^)\s]*\)|https?:\/\/[^\s)>]+/g;
const NUMBER = /\d{1,3}(?:,\d{3})+(?!\d)(?:\.\d+)?|\d+(?:\.\d+)*/g;

/** A minus sign that belongs to a number: "-5.3", not the one of "3-5", "2026-12-31" or "- 5". */
const MINUS = /(?:^|[\s(\[:=,/~〜*])[-−‐]([$€£¥]?)$/;
/** The ways to write a number below zero, or a loss, without a minus sign. */
const BELOW_ZERO_BEFORE = /(?:マイナス|負の?|氷点下|零下|(?:赤字|損失|不足|減少|下落)(?:額|幅)?(?:は|が|の|：|:)?|minus|moins|menos|meno|negative?[rns]?)[\s約]*$/i;
/** After the number and its unit: 「5円不足」, 「5%減」, 「12まで下がりました」. */
const BELOW_ZERO_AFTER = /^\s*[^\s\d、。，；;,.!?！？ぁ-ゖ]{0,6}?(?:(?:も|ほど|に|まで|だけ|ポイント)?(?:減|低下|下落|下が|下回|不足|足りな|の?赤字|の?損失|の?マイナス))/;

/** Full-width digits as ASCII digits; the text keeps its length. */
const halfWidth = (text: string) => text.replace(/[０-９．，]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

/**
 * The numbers of an English text that its translation must hold. `value`: without the commas
 * between thousands. Left out: numbers from 10,000 and numbers with a scale word (they may become
 * 「18万4000」), ordinals ("1st" may become 「最初」), and digits of names ("v2", "utf-8", ".5").
 * A number below zero holds its sign as "-" (core 0.21.0).
 */
function numbersOf(text: string): Array<{ index: number; length: number; value: string }> {
  const t = halfWidth(text).replace(NOT_PROSE, (s) => '\u0007'.repeat(s.length));
  const out: Array<{ index: number; length: number; value: string }> = [];
  for (const m of t.matchAll(NUMBER)) {
    const before = t.slice(Math.max(0, m.index - 2), m.index);
    const after = t.slice(m.index + m[0].length, m.index + m[0].length + 40);
    if (/[A-Za-z_.]$|[A-Za-z]-$/.test(before)) continue;
    if (/^(?:st|nd|rd|th)(?![A-Za-z])/.test(after) || /^[千万億兆]/.test(after)) continue;
    if (SCALE_WORD.test(after) || RANGE_SCALE.test(after) || (/[$€£¥]$/.test(before) && /^m(?![A-Za-z])/.test(after))) continue;
    const value = m[0].replaceAll(',', '');
    if (!/\..*\./.test(value) && Number(value) >= 10000) continue;
    // "09:00" may become 「9時」.
    if (value === '00' && before.endsWith(':')) continue;
    // "-5.30" and "-$5.30": the sign, with the currency mark between them.
    const minus = MINUS.exec(t.slice(Math.max(0, m.index - 3), m.index));
    const sign = minus ? 1 + minus[1].length : 0;
    out.push({ index: m.index - sign, length: m[0].length + sign, value: sign ? `-${value}` : value });
  }
  return out;
}

/** The ways to write a number: 1234 as "1,234", "1.234" or "1 234", 5.3 as "5,3", 1.50 as "1.5", 09 as "9". */
function writtenAs(value: string): RegExp {
  const end = '(?!\\d|\\.\\d|,\\d{3}(?!\\d))';
  if (/\..*\./.test(value)) return new RegExp(`(?<![\\d.])${value.replaceAll('.', '\\.')}${end}`);
  const [whole, fraction = ''] = value.split('.');
  const digits = whole.replace(/^0+(?=\d)/, '');
  const grouped = digits.replace(/\B(?=(?:\d{3})+$)/g, "[.,\\s'’]?");
  const kept = fraction.replace(/0+$/, '');
  const zeros = fraction.length - kept.length;
  const tail = kept ? `[.,]${kept}0{0,${zeros}}` : zeros ? `(?:[.,]0{1,${zeros}})?` : '';
  return new RegExp(`(?<![\\d.])0*${grouped}${tail}${end}`);
}

/** A sign directly before this number, or a word for it near the number. */
function saysBelowZero(text: string, number: RegExp): boolean {
  for (const m of text.matchAll(new RegExp(number.source, 'g'))) {
    const end = m.index + m[0].length;
    const before = text.slice(Math.max(0, m.index - 16), m.index);
    if (/[-−‐–▲△]\s?[$€£¥]?\s?$/.test(before) || BELOW_ZERO_BEFORE.test(before.replace(/[$€£¥]\s?$/, '')) || BELOW_ZERO_AFTER.test(text.slice(end, end + 16))) return true;
  }
  return false;
}

/**
 * Numbers of the English text that the translation does not hold as whole numbers (core 0.20.0):
 * "5.3" is not in 「15.3秒」 or 「6.3秒」. Each language may write them in its own way ("5,3").
 */
export function missingNumbers(src: string, out: string): string[] {
  const result = halfWidth(out);
  return numbersOf(src)
    .filter((n) => {
      if (!n.value.startsWith('-')) return !writtenAs(n.value).test(result);
      const number = writtenAs(n.value.slice(1));
      if (!number.test(result)) return true;
      return !saysBelowZero(result.replaceAll('－', '-'), number);
    })
    .map((n) => n.value);
}

/**
 * Puts these numbers (as `missingNumbers` names them) into backticks: a translator copies a code
 * span exactly. `spans`: what `unprotect` takes out of the backticks again.
 */
export function protectNumbers(text: string, numbers: string[]): { text: string; spans: string[] } {
  const wanted = new Set(numbers);
  const codeSpans = new Set([...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]));
  const spans: string[] = [];
  let out = '';
  let from = 0;
  for (const n of numbersOf(text)) {
    const raw = text.slice(n.index, n.index + n.length);
    if (!wanted.has(n.value) || codeSpans.has(raw)) continue;
    spans.push(raw);
    out += `${text.slice(from, n.index)}\`${raw}\``;
    from = n.index + n.length;
  }
  return { text: out + text.slice(from), spans };
}

/**
 * Wraps each span of the target language outside code spans in backticks. Translators copy code
 * spans exactly, so a quoted Japanese term such as 「使っていた時間」 is no longer rewritten (it
 * was, on 2026-12-03). Returns the protected text and the spans; `unprotect` removes the
 * backticks again.
 */
export function protect(text: string, lang: LanguageProfile): { text: string; spans: string[] } {
  const spans: string[] = [];
  const parts = text.split(/(`[^`\n]+`)/);
  // A term that is also a code span of the text stays as it is: `unprotect` would otherwise take
  // the backticks off the original code span too (review of 2026-12-06).
  const codeSpans = new Set(parts.filter((_, i) => i % 2 === 1).map((c) => c.slice(1, -1)));
  const out = parts.map((part, i) => {
    if (i % 2 === 1) return part; // an existing code span
    let rest = part;
    let done = '';
    for (const span of lang.keptSpans(part)) {
      const at = rest.indexOf(span);
      if (at < 0 || codeSpans.has(span)) continue;
      spans.push(span);
      done += rest.slice(0, at) + '`' + span + '`';
      rest = rest.slice(at + span.length);
    }
    return done + rest;
  });
  return { text: out.join(''), spans };
}

export function unprotect(text: string, spans: string[]): string {
  let out = text;
  for (const span of new Set(spans)) out = out.split('`' + span + '`').join(span);
  return out;
}

/** Text whose only Latin words are short ones ("to", "ms", "px"): a result without the target language is fine. */
function onlyShortWords(text: string): boolean {
  const words = text.replace(CODE_SPAN, ' ').match(/[A-Za-z]+/g) ?? [];
  return words.length <= 3 && words.every((w) => w.length <= 3);
}

export function check(src: string, out: string, glossary: Entry[], truncated: boolean, lang: LanguageProfile): CheckResult {
  const hard: string[] = [];
  const soft: string[] = [];
  if (truncated) hard.push('stopped at the token limit');
  if (!out.trim()) hard.push('empty result');
  for (const span of src.match(CODE_SPAN) ?? []) {
    if (!out.includes(span)) hard.push(`code span lost: ${span}`);
  }
  for (const span of lang.keptSpans(src)) {
    if (!out.includes(span)) hard.push(`${lang.name} span lost: ${span}`);
  }
  // A result equal to the source is a kept name or term, and "−0.07 to +0.05" may become
  // "−0.07〜+0.05"; otherwise the result must be in the target language.
  if (lang.hasTarget && out.trim() !== src.trim() && !lang.hasTarget(out) && !(onlyShortWords(src) && onlyShortWords(out))) {
    hard.push(`no ${lang.name} in the result`);
  }

  if (lang.problems && out.trim()) hard.push(...lang.problems(src, out));

  for (const e of glossary) {
    if (!out.includes(e.target)) soft.push(`glossary: ${e.en} -> ${e.target}`);
  }
  if ((src.match(/\*\*/g)?.length ?? 0) !== (out.match(/\*\*/g)?.length ?? 0)) soft.push('bold marks differ');
  for (const raw of missingNumbers(src, out)) soft.push(`number: ${raw}`);
  return { hard, soft };
}
