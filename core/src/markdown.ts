// Splits Markdown into lines whose text parts go to the translator, and puts the translated
// parts back. The Markdown structure (heading marks, list marks, indentation, table pipes,
// fenced code, HTML lines, Orca directives) stays outside the translator (HANDOVER.md 8.4).

export type Form = 'polite' | 'plain';

/** One piece of text that the translator receives. */
export interface Slot {
  src: string;
  form: Form;
}

/** One output line: literal strings and slots, in order. */
export type Line = Array<string | Slot>;

/** An opening or closing fence. A line such as ```` ```a``` ```` is a code span, not a fence (CommonMark 4.5). */
const FENCE = /^\s*(`{3,}(?=[^`]*$)|~{3,})/;
const HEADING = /^(\s*#{1,6}\s+)(.*)$/;
const LIST = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?)(.*)$/;
const QUOTE = /^(\s*(?:>\s?)+)(.*)$/;
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const HTML_LINE = /^\s*<\/?[A-Za-z][^>]*>(?:[^<]*<\/[A-Za-z]+>)?\s*$/;
const TABLE_SEP_CELL = /^\s*:?-{1,}:?\s*$/;
const LETTER = /[A-Za-z]/;

/** Letters outside code spans: text that is only code (`git push`) or numbers stays as it is. */
function hasProse(text: string): boolean {
  return LETTER.test(text.replace(/`[^`]*`/g, ''));
}

// Bold lead-ins: "**Title.** body", "**Title:** body", "**Title**: body". A bold start without
// punctuation ("**Grant the permission** and I will ...") is part of the sentence and is not split.
const LEAD_INSIDE = /^\*\*([^*]+?)([.:])\*\*\s+(.+)$/s;
const LEAD_OUTSIDE = /^\*\*([^*]+?)\*\*([.:])\s+(.+)$/s;

/**
 * The punctuation after a bold label in the target language (`LanguageProfile.labelPunct`), and
 * the space between "**Label**:" and the text ('' after the Japanese "：").
 */
export type LabelPunct = { '.': string; ':': string; space: string };

/** A sentence ends the text, or the text holds more than one sentence. */
function formOf(text: string): Form {
  const t = text.trim();
  if (/[.!?](?:\*\*|_|\)|"|')?$/.test(t) || /[.!?]\s+[A-Z]/.test(t)) return 'polite';
  return 'plain';
}

function slot(src: string, form?: Form): Slot {
  return { src, form: form ?? formOf(src) };
}

/** A bold title is a label ("Output", "Next step") or a whole sentence ("The mod covers both
 * directions"). A sentence keeps the polite form of the text around it. */
function titleForm(title: string, punct: string | undefined): Form {
  return punct === '.' && title.trim().split(/\s+/).length >= 4 ? 'polite' : 'plain';
}

/** Text with a bold lead-in becomes three parts: title, punctuation, body. */
function withLead(text: string, punct: LabelPunct): Line {
  let m = LEAD_INSIDE.exec(text);
  if (m) {
    // A sentence keeps its period, and the translation brings its own (for example "。").
    if (titleForm(m[1], m[2]) === 'polite') return ['**', slot(m[1] + m[2], 'polite'), '** ', slot(m[3])];
    return ['**', slot(m[1], 'plain'), `${punct[m[2] as '.' | ':']}** `, slot(m[3])];
  }
  m = LEAD_OUTSIDE.exec(text);
  if (m && hasProse(m[3])) {
    return ['**', slot(m[1], titleForm(m[1], m[2])), `**${punct[m[2] as '.' | ':']}${punct.space}`, slot(m[3])];
  }
  return [slot(text)];
}

/** Splits a table row into cells. A pipe inside backticks or after a backslash is not a border. */
function splitRow(row: string): string[] {
  let body = row.trim();
  if (body.startsWith('|')) body = body.slice(1);
  if (body.endsWith('|') && !body.endsWith('\\|')) body = body.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  let tick = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '\\' && body[i + 1] === '|') {
      cur += '\\|';
      i++;
      continue;
    }
    if (c === '`') tick = !tick;
    if (c === '|' && !tick) {
      cells.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  cells.push(cur);
  return cells;
}

function tableLine(raw: string, punct: LabelPunct): Line {
  const indent = /^\s*/.exec(raw)![0];
  const cells = splitRow(raw);
  if (cells.every((c) => TABLE_SEP_CELL.test(c))) return [raw];
  const out: Line = [indent + '|'];
  for (const cell of cells) {
    const text = cell.trim();
    if (hasProse(text)) {
      out.push(' ', ...withLead(text, punct), ' |');
    } else {
      out.push(` ${text} |`);
    }
  }
  return out;
}

/** Lines that pass unchanged. */
function isKept(line: string): boolean {
  const t = line.trim();
  return t === '' || t.startsWith('::orca-') || RULE.test(line) || HTML_LINE.test(line);
}

/** True when the line starts a new block and so ends a paragraph or a list item. */
function isBlockStart(line: string): boolean {
  return (
    isKept(line) ||
    FENCE.test(line) ||
    HEADING.test(line) ||
    LIST.test(line) ||
    QUOTE.test(line) ||
    line.trimStart().startsWith('|')
  );
}

export function parse(text: string, punct: LabelPunct): Line[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: Line[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = FENCE.exec(line);
    if (fence) {
      // Fenced code: kept as it is up to the closing fence (or to the end of the text).
      const mark = fence[1];
      out.push([line]);
      i++;
      while (i < lines.length) {
        const l = lines[i];
        out.push([l]);
        i++;
        const close = FENCE.exec(l);
        if (close && close[1][0] === mark[0] && close[1].length >= mark.length && l.trim() === close[1]) break;
      }
      continue;
    }
    if (isKept(line)) {
      out.push([line]);
      i++;
      continue;
    }
    if (line.trimStart().startsWith('|')) {
      out.push(tableLine(line, punct));
      i++;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      out.push([heading[1], ...(hasProse(heading[2]) ? withLead(heading[2], punct) : [heading[2]])]);
      i++;
      continue;
    }
    const quote = QUOTE.exec(line);
    if (quote) {
      out.push([quote[1], ...(hasProse(quote[2]) ? withLead(quote[2], punct) : [quote[2]])]);
      i++;
      continue;
    }
    // A list item or a paragraph, with its continuation lines joined.
    const item = LIST.exec(line);
    const prefix = item ? item[1] : /^\s*/.exec(line)![0];
    const parts = [item ? item[2] : line.trim()];
    i++;
    while (i < lines.length && !isBlockStart(lines[i])) {
      parts.push(lines[i].trim());
      i++;
    }
    const joined = parts.join(' ').trim();
    out.push([prefix, ...(hasProse(joined) ? withLead(joined, punct) : [joined])]);
  }
  return out;
}

/** The kind of block that a parsed line is (core 0.18.0: the role of a recorded piece). */
export function roleOf(line: Line): 'prose' | 'heading' | 'list' | 'quote' | 'table' {
  const head = typeof line[0] === 'string' ? line[0] : '';
  if (/^\s*\|$/.test(head)) return 'table';
  if (HEADING.test(head + 'x')) return 'heading';
  if (QUOTE.test(head) && head.trim().startsWith('>')) return 'quote';
  if (LIST.test(head + 'x')) return 'list';
  return 'prose';
}

export function slots(lines: Line[]): Slot[] {
  return lines.flatMap((l) => l.filter((p): p is Slot => typeof p !== 'string'));
}

/** At most this much of the text before a slot goes to the translator. */
const BEFORE_MAX = 300;

/** The end of a text, cut at the start of a sentence or else of a word. */
export function tail(text: string, max = BEFORE_MAX): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const end = t.slice(-max);
  const at = /[.!?]["')\]]*\s+(?=\S)/.exec(end) ?? /\s+/.exec(end);
  return at ? end.slice(at.index + at[0].length) : end;
}

/**
 * The slots with the text that stands before each one (core 0.17.0): the translator gets it for
 * reference, so that "The order is fixed now" after a text about columns is not about a purchase.
 * A table cell gets the text before the table: a neighbouring cell says little, and the same cell
 * in another row keeps its stored translation. `skip`: text that does not count (already in the
 * target language). `initial`: the text before the whole part, for a part of a longer document.
 */
export function slotsWithBefore(lines: Line[], skip: (src: string) => boolean = () => false, initial = ''): Array<{ slot: Slot; before: string }> {
  return walk(lines, skip, initial).slots;
}

/** The text that stands before whatever follows these lines (core 0.20.0). */
export function textAfter(lines: Line[], skip: (src: string) => boolean = () => false, initial = ''): string {
  return walk(lines, skip, initial).before;
}

function walk(lines: Line[], skip: (src: string) => boolean, initial: string): { slots: Array<{ slot: Slot; before: string }>; before: string } {
  const out: Array<{ slot: Slot; before: string }> = [];
  let before = initial;
  for (const line of lines) {
    const table = typeof line[0] === 'string' && /^\s*\|$/.test(line[0]);
    for (const part of line) {
      if (typeof part === 'string') continue;
      out.push({ slot: part, before });
      if (!table && !skip(part.src)) before = tail(part.src);
    }
  }
  return { slots: out, before };
}

/** Puts the text together. `render` gives the text of each slot. */
export function render(lines: Line[], text: (s: Slot) => string): string {
  return lines.map((l) => l.map((p) => (typeof p === 'string' ? p : text(p))).join('')).join('\n');
}

/**
 * Splits a long text into pieces of whole sentences, each at most `max` characters if possible
 * (a single longer sentence stays one piece). A sentence ends at ".", "!" or "?" (with closing
 * quotes or brackets) followed by a space, outside code spans; "1.2", "example.com" and
 * `a.b` are not ends. The pieces are cut from the text itself, so no text can be lost: until
 * core 0.7.0 a regular expression dropped the text before a dot inside a word (found by the
 * review of 2026-12-06).
 */
export function splitLong(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const code = [...text.matchAll(/`[^`\n]*`/g)].map((m) => [m.index, m.index + m[0].length]);
  const inCode = (at: number) => code.some(([a, b]) => at >= a && at < b);
  const sentences: string[] = [];
  let start = 0;
  for (const m of text.matchAll(/[.!?]+["')\]]*(?=\s)/g)) {
    if (inCode(m.index)) continue;
    const end = m.index + m[0].length;
    sentences.push(text.slice(start, end));
    start = end;
  }
  sentences.push(text.slice(start));
  const out: string[] = [];
  let cur = '';
  for (const s of sentences) {
    if (cur.trim() && cur.length + s.length > max) {
      out.push(cur.trim());
      cur = '';
    }
    cur += s;
  }
  if (cur.trim()) out.push(cur.trim());
  // Every character outside spaces must be in a piece; otherwise send the text whole.
  const bare = (s: string) => s.replace(/\s+/g, '');
  return bare(out.join('')) === bare(text) ? out : [text];
}
