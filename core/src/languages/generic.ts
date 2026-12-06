// The profile for languages without their own rules. It has only the checks that hold for any
// language (empty result, stop at the token limit, code spans kept); it never skips text as
// "already translated", and it keeps no spans of the target language.

import type { LanguageProfile } from './profile.ts';

export function generic(code: string, name: string): LanguageProfile {
  return {
    code,
    name,
    tested: false,
    isMostlyTarget: () => false,
    keptSpans: () => [],
    joiner: ' ',
    labelPunct: { '.': '.', ':': ':', space: ' ' },
    finishPlain: (text) => text,
    untranslatedMark: '[not translated] ',
    foldLabel: 'Original (English)',
    chatContext:
      'A chat reply from an AI coding assistant to a software developer. ' +
      "In the reply, 'I' is the assistant and 'you' is the developer. " +
      `Translate into natural ${name}. Keep text inside backticks, file paths, URLs, identifiers, numbers and product names exactly as they are.`,
    docContext:
      'A technical document (a plan, a report or a handover note) written in English by an AI coding assistant for a software developer. ' +
      `Translate into natural ${name}. Keep text inside backticks, file paths, URLs, identifiers, numbers and product names exactly as they are.`,
  };
}
