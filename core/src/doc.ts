// The document tool (PLAN.md section 7, phase 2): an English Markdown document gets a copy in the
// target language beside it, `name.md` -> `name.<code>.md` (for example `name.ja.md`).
//
// The unit is a chunk: the text between blank lines (a fenced code block is one chunk, blank
// lines inside it included). The first line of the translated file records the hash of every
// English chunk. On the next run, a chunk whose hash is known keeps the translated text that the
// file holds now, so corrections by hand survive. Only new or changed chunks are translated.
//
// A chunk that did not translate fully (the core was unavailable, or blocks stayed English with
// the mark) is recorded as `!<hash>`. The next run translates it again and replaces only the lines
// with the mark, so a correction by hand in another line stays (core 0.20.0). Text without a mark
// that is not the English chunk was corrected by hand: it is kept and counts as done.
//
// A translated file without this first line (for example a reading copy corrected by hand) is
// never overwritten unless `force` is set.
//
// Corrections by hand (core 0.20.0): identical English chunks keep their own translations, because
// the chunks of the last run are matched by their place in the document, not by their hash alone.
// A translated file that changes while the tool runs is not overwritten: the run stops.
//
// Write contract (step 3): the first line names the source file, the target language and the
// status of every chunk: `<!-- solomons-ring: from plan.md; lang: ja; chunks: a1b2..,!c3d4.. -->`.
// A file written for another language is not overwritten without `force`. The output is never
// the source itself, and it is replaced atomically (a temporary file, then a rename), so a reader
// never sees half a file and a failed run leaves the old file as it was.

import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import type { LanguageProfile } from './languages/profile.ts';
import { parse, textAfter } from './markdown.ts';

/** What the document tool needs from the language profile. */
export type DocLanguage = Pick<LanguageProfile, 'code' | 'name' | 'untranslatedMark' | 'labelPunct' | 'isMostlyTarget'>;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** An opening or closing fence. A line such as ```` ```a``` ```` is a code span, not a fence (CommonMark 4.5). */
const FENCE = /^\s*(`{3,}(?=[^`]*$)|~{3,})/;
// The `lang` field is missing in files of core 0.9 and older.
const MARKER = /^<!-- solomons-ring: from (.+?);(?: lang: ([A-Za-z0-9-]+);)? chunks: ([0-9a-f!,]*) -->$/;

/** Same file? Windows and macOS file names ignore case. */
function samePath(a: string, b: string): boolean {
  return process.platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase();
}

/** Writes the whole file or nothing. An existing file keeps its permissions. */
function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    const mode = existsSync(path) ? statSync(path).mode & 0o777 : undefined;
    writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx', ...(mode === undefined ? {} : { mode }) });
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** `before`: the end of the English text before the chunk, for reference (core 0.20.0). */
export type ChunkTranslator = (text: string, cwd: string, before: string, signal?: AbortSignal) => Promise<{ text: string; status: string }>;

export interface DocResult {
  source: string;
  output: string;
  chunks: number;
  reused: number;
  translated: number;
  copied: number;
  untranslatedMarks: number;
  /** Chunks that stayed English as a whole, without a mark: the translator gave nothing. */
  failed: number;
  status: string;
}

/** Splits Markdown into chunks between blank lines. Fenced code stays one chunk. */
export function chunks(md: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let fence: string | undefined;
  for (const line of md.replace(/\r\n/g, '\n').split('\n')) {
    const f = FENCE.exec(line);
    if (fence) {
      cur.push(line);
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && line.trim() === f[1]) fence = undefined;
      continue;
    }
    if (f) {
      fence = f[1];
      cur.push(line);
      continue;
    }
    if (line.trim() === '') {
      if (cur.length) out.push(cur.join('\n'));
      cur = [];
      continue;
    }
    cur.push(line);
  }
  if (cur.length) out.push(cur.join('\n'));
  return out;
}

export function chunkHash(chunk: string): string {
  return createHash('sha256').update(chunk.trim()).digest('hex').slice(0, 12);
}

const startsWithFence = (chunk: string): boolean => FENCE.test(chunk.split('\n')[0]);

/** Text after the end of the fenced code that the chunk starts with, without a blank line between them. */
function textAfterFence(chunk: string): boolean {
  const lines = chunk.split('\n');
  const open = FENCE.exec(lines[0])?.[1];
  if (!open) return false;
  const end = lines.findIndex((l, i) => i > 0 && l.trim()[0] === open[0] && FENCE.exec(l)?.[1] === l.trim() && l.trim().length >= open.length);
  return end >= 0 && end < lines.length - 1;
}

/** Chunks that PLaMo never needs: fenced code and HTML-only chunks are copied as they are. */
function copyAsIs(chunk: string): boolean {
  return (startsWithFence(chunk) && !textAfterFence(chunk)) || /^\s*<[^>]+>\s*$/.test(chunk);
}

/** Whether a further chunk after this one stays a chunk of its own: no fence is left open. */
const isClosed = (text: string): boolean => chunks(`${text}\n\nx`).length === chunks(text).length + 1;

/** Larger files are refused: a document of this size would keep the translator busy for hours. */
const MAX_SOURCE_BYTES = 5 * 1024 * 1024;

/** Reads the file that `verify` has allowed: the opened file is the one that lies at the path. */
function readVerified(path: string, verify: (() => void) | undefined): string {
  // Never waits, also when the path has become a pipe.
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    // First the permission, then anything that tells about the file.
    verify?.();
    const [open, now] = [fstatSync(fd, { bigint: true }), statSync(path, { bigint: true })];
    if (!open.isFile()) throw new Error(`${basename(path)} is not a file`);
    if (open.size > MAX_SOURCE_BYTES) throw new Error(`${basename(path)} is larger than ${MAX_SOURCE_BYTES / 1024 / 1024} MB: split it`);
    if (open.ino !== now.ino || open.dev !== now.dev) throw new Error(`${basename(path)} was replaced while it was read; run the tool again`);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export function outputPathFor(source: string, code: string): string {
  return source.replace(/(\.[^.\\/]+)?$/, (ext) => `.${code}${ext || '.md'}`);
}

/**
 * For each chunk the chunk of the last run that it continues, or undefined. A chunk that both
 * documents hold once is matched wherever it stands. A repeated one ("Done.") follows its
 * neighbours: first the chunk before it, then the one after it, so that it keeps its own
 * translation also when sections change their order. The rest is matched in order. The time grows
 * with the number of chunks only.
 */
export function matchChunks(old: string[], now: string[]): Array<number | undefined> {
  const match: Array<number | undefined> = now.map(() => undefined);
  const used = new Set<number>();
  const take = (i: number | undefined, j: number) => {
    if (i === undefined || match[j] !== undefined || used.has(i) || old[i] === undefined || old[i] !== now[j]) return;
    match[j] = i;
    used.add(i);
  };
  const places = (list: string[]) => {
    const m = new Map<string, number[]>();
    list.forEach((h, i) => {
      const at = m.get(h);
      if (at) at.push(i);
      else m.set(h, [i]);
    });
    return m;
  };
  const inOld = places(old);
  const inNow = places(now);
  for (const [h, js] of inNow) if (js.length === 1 && inOld.get(h)?.length === 1) take(inOld.get(h)![0], js[0]);
  const next = (i: number | undefined, step: number) => (i === undefined ? undefined : i + step);
  for (let j = 0; j < now.length; j++) take(j === 0 ? 0 : next(match[j - 1], 1), j);
  for (let j = now.length - 1; j >= 0; j--) take(j === now.length - 1 ? old.length - 1 : next(match[j + 1], -1), j);
  for (const [h, js] of inNow) {
    const free = (inOld.get(h) ?? []).filter((i) => !used.has(i));
    let k = 0;
    for (const j of js) if (match[j] === undefined) take(free[k++], j);
  }
  return match;
}

/**
 * A translation as one chunk: a blank line that the translator added would make two chunks, and the
 * next run would refuse the file. Blank lines inside fenced code stay.
 */
function asOneChunk(text: string, mayStayOpen: boolean): string {
  const one = chunks(text).join('\n');
  // Code that the translator opened and did not close would take in the rest of the document.
  return (mayStayOpen || isClosed(one)) && chunks(one).length === 1 ? one : '';
}

/** The old text with the lines that hold the mark taken from the new translation, when both have the same lines. */
function withNewLines(old: string, fresh: string, hasMark: (line: string) => boolean): string {
  const a = old.split('\n');
  const b = fresh.split('\n');
  return a.length === b.length ? a.map((l, i) => (hasMark(l) ? b[i] : l)).join('\n') : old;
}

/** The result, or the reason of the signal as soon as it aborts (a running chunk then ends unseen). */
function orAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise((done, failed) => {
    const stop = () => failed(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    work.then(done, failed).finally(() => signal.removeEventListener('abort', stop));
  });
}

const MAX_AGAIN = 3;

export async function translateDocument(
  sourcePath: string,
  translate: ChunkTranslator,
  lang: DocLanguage,
  /**
   * keepForeign: never overwrite a file without this tool's first line, even with force (HTTP).
   * again, done: only for the tool itself, when the document changed during the run.
   * verify: throws when the source path may not be used (any more); asked before reading and writing.
   */
  opts: { out?: string; force?: boolean; keepForeign?: boolean; onProgress?: (done: number, total: number) => void; signal?: AbortSignal; verify?: () => void; again?: number; done?: Map<string, { text: string; status: string }> } = {},
): Promise<DocResult> {
  const source = resolve(sourcePath);
  if (new RegExp(`\\.${escapeRe(lang.code)}\\.[^.]+$`, 'i').test(source)) throw new Error(`${basename(source)} is already a ${lang.name} copy`);
  const output = resolve(opts.out ?? outputPathFor(source, lang.code));
  if (samePath(output, source)) throw new Error('the output file must not be the English document itself');
  // The core puts the mark in front of an English block; a document may also mention the mark.
  const markRe = new RegExp(`${escapeRe(lang.untranslatedMark)}(?=[A-Za-z0-9*_\`"'(\\[])`, 'g');
  const hasMark = (text: string) => (text.match(markRe) ?? []).length > 0;
  const english = readVerified(source, opts.verify);
  // With a check of the path, the copy must be a file of its own: a link would lead to another text.
  if (opts.verify && lstatSync(output, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${basename(output)} is a link; remove it first`);
  const en = chunks(english);
  const hashes = en.map(chunkHash);

  // Translated text of the chunks of the last run, as the file holds it now.
  let known: Array<{ hash: string; text: string; failed: boolean }> = [];
  const readOutput = () => (existsSync(output) ? readFileSync(output, 'utf8') : undefined);
  const atStart = readOutput();
  if (atStart !== undefined) {
    const [first, ...rest] = atStart.replace(/\r\n/g, '\n').split('\n');
    const m = MARKER.exec(first.trim());
    if (!m) {
      if (opts.keepForeign) {
        throw new Error(`${basename(output)} exists and was not written by this tool (it may hold corrections by hand); this entrance never overwrites it: rename or delete it first`);
      }
      if (!opts.force) {
        throw new Error(`${basename(output)} exists and was not written by this tool (it may hold corrections by hand); use force to overwrite it, or choose another output file`);
      }
    } else if (m[2] !== undefined && m[2].toLowerCase() !== lang.code.toLowerCase() && !opts.force) {
      throw new Error(`${basename(output)} was written for the language "${m[2]}", not "${lang.code}"; use force to overwrite it, or choose another output file`);
    } else if (m[2] === undefined || m[2].toLowerCase() === lang.code.toLowerCase()) {
      const oldHashes = m[3] ? m[3].split(',') : [];
      const ja = chunks(rest.join('\n'));
      if (ja.length === oldHashes.length) {
        known = oldHashes.map((h, i) => ({ hash: h.replace(/^!/, ''), text: ja[i], failed: h.startsWith('!') }));
      } else if (!opts.force) {
        throw new Error(
          `${basename(output)} has ${ja.length} chunks but its first line lists ${oldHashes.length}; blank lines were added or removed by hand. ` +
            'Use force to translate the changed document again (corrections by hand in that file are lost).',
        );
      }
    }
  }

  const cwd = dirname(source);
  const parts: string[] = [];
  const r: DocResult = { source, output, chunks: en.length, reused: 0, translated: 0, copied: 0, untranslatedMarks: 0, failed: 0, status: 'ok' };
  const failed: boolean[] = [];
  const match = matchChunks(known.map((k) => k.hash), hashes);
  // A further copy of a chunk gets the known text only when there is one text to choose from.
  const texts = new Map<string, (typeof known)[number] | undefined>();
  for (const k of known) texts.set(k.hash, !texts.has(k.hash) || texts.get(k.hash)?.text === k.text ? k : undefined);
  const done = opts.done ?? new Map<string, { text: string; status: string }>();
  let before = '';
  for (let i = 0; i < en.length; i++) {
    opts.signal?.throwIfAborted();
    opts.onProgress?.(i, en.length);
    const chunk = en[i];
    const at = match[i];
    const old = at === undefined ? texts.get(hashes[i]) : known[at];
    // A failed chunk that nobody has corrected since is translated again.
    // So is text behind code that older cores copied (core 0.21.0).
    const retry = old !== undefined && (old.failed || textAfterFence(chunk)) && (old.text.trim() === chunk.trim() || hasMark(old.text));
    if (old !== undefined && !retry) {
      parts.push(old.text);
      failed.push(false);
      r.reused++;
    } else if (copyAsIs(chunk)) {
      parts.push(chunk);
      failed.push(false);
      r.copied++;
    } else {
      // A run that starts again for a changed document keeps what it has translated already.
      const t = opts.done?.get(chunk) ?? (await orAborted(translate(chunk, cwd, before, opts.signal), opts.signal));
      done.set(chunk, t);
      const fresh = t.status === 'ok' || t.status === 'partial' ? asOneChunk(t.text, !isClosed(chunk)) : '';
      let text = fresh || chunk;
      // Some lines of the old text are translated, perhaps corrected by hand: only the lines with
      // the mark are replaced.
      if (retry && hasMark(old.text)) text = fresh ? withNewLines(old.text, fresh, hasMark) : old.text;
      parts.push(text);
      const bad = (t.status !== 'ok' && t.status !== 'skipped') || (t.status === 'ok' && !fresh) || hasMark(text);
      if (bad && !fresh && !hasMark(text)) r.failed++;
      else r.translated++;
      failed.push(bad);
      if (bad) r.status = 'partial';
    }
    if (!copyAsIs(chunk)) before = textAfter(parse(chunk, lang.labelPunct), (s) => lang.isMostlyTarget(s), before);
    r.untranslatedMarks += (parts[parts.length - 1].match(markRe) ?? []).length;
  }
  opts.signal?.throwIfAborted();
  // Never a copy of a text that is no longer there: the run starts again with the new one.
  if (readVerified(source, opts.verify) !== english) {
    const again = (opts.again ?? 0) + 1;
    if (again > MAX_AGAIN) throw new Error(`${basename(source)} changed again and again while it was translated, so nothing was written; run the tool when it is finished`);
    return translateDocument(sourcePath, translate, lang, { ...opts, again, done });
  }
  if (readOutput() !== atStart) {
    throw new Error(`${basename(output)} was changed while the document was translated, so it was not overwritten; run the tool again (the finished translations are stored)`);
  }
  // The next run finds the chunks by their number: a file that reads otherwise is never written.
  const open = parts.findIndex((p, i) => i < parts.length - 1 && !isClosed(p));
  if (open >= 0 || chunks(parts.join('\n\n')).length !== parts.length) {
    throw new Error(`${basename(output)} was not written: ${open >= 0 ? `part ${open + 1} of the translation leaves a code block open` : 'its parts do not match the English document'}; correct the code block in it, or use force`);
  }
  opts.verify?.();
  const marker = `<!-- solomons-ring: from ${basename(source)}; lang: ${lang.code}; chunks: ${hashes.map((h, i) => (failed[i] ? `!${h}` : h)).join(',')} -->`;
  writeAtomic(output, `${marker}\n${parts.join('\n\n')}\n`);
  return r;
}

export function summary(r: DocResult, lang: DocLanguage): string {
  return (
    `${basename(r.output)}: ${r.chunks} chunks, ${r.translated} translated, ${r.reused} kept from the last run, ${r.copied} copied (code)` +
    (r.untranslatedMarks ? `; ${r.untranslatedMarks} block(s) stayed English with the mark ${lang.untranslatedMark.trim()} — correct them by hand or ask again` : '') +
    (r.failed ? `; ${r.failed} chunk(s) were NOT translated and stayed English: run the tool again` : '') +
    '.'
  );
}
