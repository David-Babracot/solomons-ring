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
const SCALE_WORD = /^\s*(?:million|billion|thousand|trillion|k\b|m\b)/i;

function normalise(text: string): string {
  return text.replace(/[\s,，]/g, '').replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0));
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
  const plain = src.replace(CODE_SPAN, ' ');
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
  const flat = normalise(out);
  const numberRe = /\d+(?:[.,]\d+)*/g;
  let m: RegExpExecArray | null;
  while ((m = numberRe.exec(plain)) !== null) {
    const raw = m[0];
    const value = normalise(raw);
    const after = plain.slice(m.index + raw.length, m.index + raw.length + 12);
    // PLaMo writes "184,000" as "18万4000" and "75.5 million" as "7,550万", which is correct.
    if (SCALE_WORD.test(after) || Number(value.replace(/\.(?=.*\.)/g, '')) >= 10000) continue;
    if (!flat.includes(value)) soft.push(`number: ${raw}`);
  }
  return { hard, soft };
}
