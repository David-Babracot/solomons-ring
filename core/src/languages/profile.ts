// What the core needs to know about the target language (PLAN-plugin.md section 6). The source
// language is always English. `ja` is the tested profile; every other language uses `generic`,
// which has only the checks that are safe for any language.

import type { LabelPunct } from '../markdown.ts';

export interface LanguageProfile {
  /** The language code, for example 'ja' or 'de'. */
  code: string;
  /** The English name of the language, for prompts and for the instruction to the agent. */
  name: string;
  /** True for profiles that were tested with real replies. */
  tested: boolean;
  /** Text that is mainly in the target language already: it is not translated. */
  isMostlyTarget(text: string): boolean;
  /** The result must hold text of the target language (unless it equals the source). Undefined: no such check. */
  hasTarget?: (text: string) => boolean;
  /**
   * Spans of the target language inside the English text (outside code spans) that must reach the
   * result unchanged, for example a Japanese term that the agent quotes from a Japanese screen.
   */
  keptSpans(text: string): string[];
  /** More hard failures that only this language can judge (the kind before a colon goes into the log). Undefined: none. */
  problems?: (src: string, out: string) => string[];
  /**
   * True when the language writes numbers as English does (1,234.5): only then a missing number may
   * be handed to the translator as it stands (core 0.20.0). In German, 1,234 is another number.
   */
  englishNumbers?: boolean;
  /** Joins the pieces of a long paragraph after the translation. */
  joiner: string;
  /** The punctuation after a bold label ("**Title.** body", "**Title:** body", "**Title**: body"). */
  labelPunct: LabelPunct;
  /** Cleans the end of a translation in the plain form (a heading or a label). */
  finishPlain(text: string): string;
  /** Put in front of a block that stays English. */
  untranslatedMark: string;
  /** The label of the folded English original under a translated chat reply. */
  foldLabel: string;
  /** The context sentence for chat replies; a project description follows it. */
  chatContext: string;
  /** The context sentence for documents (the document tool). */
  docContext: string;
}
