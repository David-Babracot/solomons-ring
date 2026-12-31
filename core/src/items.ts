// Translation of short separate strings (step 3): the question, header, labels and descriptions
// of a question card. `POST /translate/items {items: string[]}` -> `{items: [{text, translated}]}`.
//
// The strings go to the engine as one Markdown list, one item per string, so they share one
// request, the queue order of a chat, and the cache of single list items. The answer is mapped
// back by position. A string that stays English comes back unchanged with `translated: false`,
// without the mark, so a client can show it as it is.

import type { Purpose } from './cache.ts';
import type { LanguageProfile } from './languages/profile.ts';
import type { Engine, Status } from './translate.ts';

export const MAX_ITEMS = 200;

export interface ItemResult {
  text: string;
  translated: boolean;
}

export interface ItemsResult {
  items: ItemResult[];
  status: Status | 'mismatch';
  ms: number;
}

export async function translateItems(
  engine: Engine,
  lang: Pick<LanguageProfile, 'untranslatedMark'>,
  items: string[],
  opts: { session?: string; cwd?: string; deadlineMs?: number; store?: boolean; purpose?: Purpose } = {},
): Promise<ItemsResult> {
  const t0 = Date.now();
  // One line per item: line breaks and runs of spaces become one space.
  const src = items.map((s) => s.split(/\s+/).filter(Boolean).join(' '));
  const unchanged = (status: ItemsResult['status']): ItemsResult => ({ items: items.map((text) => ({ text, translated: false })), status, ms: Date.now() - t0 });
  const real = src.map((s, i) => ({ s, i })).filter((x) => x.s !== '');
  if (real.length === 0) return unchanged('skipped');
  const r = await engine.translate({
    text: real.map((x) => `- ${x.s}`).join('\n'),
    session: opts.session,
    cwd: opts.cwd,
    deadlineMs: opts.deadlineMs ?? 20_000,
    kind: 'chat',
    purpose: opts.purpose,
    ...(opts.store === false ? { store: false } : {}),
  });
  if (r.status === 'unavailable' || r.status === 'skipped') return { ...unchanged(r.status), ms: r.ms };
  const lines = r.text.split('\n').filter((l) => l.trim() !== '');
  if (lines.length !== real.length || !lines.every((l) => l.startsWith('- '))) return { ...unchanged('mismatch'), ms: r.ms };
  const mark = lang.untranslatedMark.trim();
  const out = unchanged(r.status);
  real.forEach((x, k) => {
    const t = lines[k].slice(2).trim();
    if (t === '' || (mark !== '' && t.startsWith(mark)) || t === x.s) return;
    out.items[x.i] = { text: t, translated: true };
  });
  return { ...out, ms: r.ms };
}
