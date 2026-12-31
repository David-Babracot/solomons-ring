// The translation models of the PLaMo API (`plamo-3.0-translate`, `plamo-3.0-translate-trial`), read
// from https://docs.plamo.preferredai.jp/ja/translate on 2026-12-30. They have the OpenAI chat API,
// but no prompt: the user message is the text alone, and the languages, the context, the glossary
// and the form go into `chat_template_kwargs`. A system message is an error (400).

import type { PieceRequest } from './backend.ts';

/** Part of the cache key: raise it when the request changes. */
export const PLAMO_API_VERSION = 1;

/**
 * The names of the PLaMo API only. A local PLaMo (`plamo-3-translate-31b`, `pfnet/plamo-3-translate`)
 * keeps the chat prompt: not every local server fills the model's template.
 */
export function isPlamoTranslate(model: string): boolean {
  return /^plamo-\d+\.\d+-translate(?:-|$)/i.test(model.trim());
}

/** Pieces at the same time when the settings name no `maxConcurrency` (a reply has many short pieces). */
export const PLAMO_CONCURRENCY = 4;

/**
 * Calls per minute up to which documents may start a piece. The API refused more than about 100
 * requests in one minute (seen on 2026-12-30; its documentation names no number).
 */
export const PLAMO_BACKGROUND_PER_MINUTE = 60;

/** The API refuses text with the model's control tokens. */
const safe = (text: string) => text.replaceAll('<|plamo:', '<|plamo :');

/** The API's language codes have no region, except the two kinds of Chinese. */
export function plamoLanguage(code: string): string {
  const c = code.toLowerCase();
  if (/^zh-(?:hant|tw|hk|mo)\b/.test(c)) return 'zh-hant';
  if (/^zh\b/.test(c)) return 'zh-hans';
  return c.split('-')[0];
}

export function plamoRequest(req: PieceRequest): { messages: Array<{ role: 'user'; content: string }>; chat_template_kwargs: Record<string, unknown> } {
  const target = plamoLanguage(req.to);
  const glossary = req.glossary.filter((e) => e.en.trim() && e.target.trim()).map((e) => ({ source: safe(e.en), target: safe(e.target) }));
  return {
    messages: [{ role: 'user', content: safe(req.text) }],
    chat_template_kwargs: {
      source_lang: plamoLanguage(req.from),
      target_lang: target,
      ...(req.context ? { context: safe(req.context) } : {}),
      ...(glossary.length ? { glossary } : {}),
      // The API takes a form for Japanese only.
      ...(req.form && target === 'ja' ? { form: req.form } : {}),
    },
  };
}
