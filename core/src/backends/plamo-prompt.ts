// The prompt format of PLaMo 3 Translate (HANDOVER.md section 6).

import type { Entry } from '../glossary.ts';
import type { Form } from '../markdown.ts';

/** Part of the cache key: raise it when the prompt changes, so that old translations are not served. */
export const PROMPT_VERSION = 1;

const T = '<|plamo:tag|>';
const M = '<|plamo:msg|>';
const K = '<|plamo:key|>';
const V = '<|plamo:val|>';

export const STOP = [T, '<|plamo:bos|>'];

function safe(text: string): string {
  return text.replaceAll('<|plamo:', '<|plamo :');
}

export function buildPrompt(
  src: string,
  dst: string,
  text: string,
  context: string,
  glossary: Entry[],
  form?: Form,
): string {
  const gloss = glossary.length
    ? `${T}glossary` + glossary.map((e) => `<|plamo:index|>${safe(e.en)}<|plamo:item|>${safe(e.target)}`).join('')
    : '';
  const tail = form ? `${K}form${V}${form}` : '';
  return (
    `${T}dataset${M}translation${T}context${M}${safe(context)}${gloss}` +
    `${T}input${K}lang${V}${src}${M}${safe(text)}${T}output${K}lang${V}${dst}${tail}${M}`
  );
}
