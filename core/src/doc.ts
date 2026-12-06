// The document tool (PLAN.md section 7, phase 2): an English Markdown document gets a copy in the
// target language beside it, `name.md` -> `name.<code>.md` (for example `name.ja.md`).
//
// The unit is a chunk: the text between blank lines (a fenced code block is one chunk, blank
// lines inside it included). The first line of the translated file records the hash of every
// English chunk. On the next run, a chunk whose hash is known keeps the translated text that the
// file holds now, so corrections by hand survive. Only new or changed chunks are translated.
//
// A chunk that did not translate fully (the core was unavailable, or blocks stayed English with
// the mark) is recorded as `!<hash>`. The next run translates it again, unless the file's text for
// it has changed since (someone corrected it by hand): then it is kept and counts as done.
//
// A translated file without this first line (for example a reading copy corrected by hand) is
// never overwritten unless `force` is set.
//
// Write contract (step 3): the first line names the source file, the target language and the
// status of every chunk: `<!-- solomons-ring: from plan.md; lang: ja; chunks: a1b2..,!c3d4.. -->`.
// A file written for another language is not overwritten without `force`. The output is never
// the source itself, and it is replaced atomically (a temporary file, then a rename), so a reader
// never sees half a file and a failed run leaves the old file as it was.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import type { LanguageProfile } from './languages/profile.ts';

/** What the document tool needs from the language profile. */
export type DocLanguage = Pick<LanguageProfile, 'code' | 'name' | 'untranslatedMark'>;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const FENCE = /^\s*(`{3,}|~{3,})/;
// The `lang` field is missing in files of core 0.9 and older.
const MARKER = /^<!-- solomons-ring: from (.+?);(?: lang: ([A-Za-z0-9-]+);)? chunks: ([0-9a-f!,]*) -->$/;

/** Same file? Windows and macOS file names ignore case. */
function samePath(a: string, b: string): boolean {
  return process.platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase();
}

/** Writes the whole file or nothing. */
function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, text, 'utf8');
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export type ChunkTranslator = (text: string, cwd: string) => Promise<{ text: string; status: string }>;

export interface DocResult {
  source: string;
  output: string;
  chunks: number;
  reused: number;
  translated: number;
  copied: number;
  untranslatedMarks: number;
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

/** Chunks that PLaMo never needs: fenced code and HTML-only chunks are copied as they are. */
function copyAsIs(chunk: string): boolean {
  return FENCE.test(chunk.split('\n')[0]) || /^\s*<[^>]+>\s*$/.test(chunk);
}

export function outputPathFor(source: string, code: string): string {
  return source.replace(/(\.[^.\\/]+)?$/, (ext) => `.${code}${ext || '.md'}`);
}

export async function translateDocument(
  sourcePath: string,
  translate: ChunkTranslator,
  lang: DocLanguage,
  /** keepForeign: never overwrite a file without this tool's first line, even with force (HTTP). */
  opts: { out?: string; force?: boolean; keepForeign?: boolean } = {},
): Promise<DocResult> {
  const source = resolve(sourcePath);
  if (new RegExp(`\\.${escapeRe(lang.code)}\\.[^.]+$`, 'i').test(source)) throw new Error(`${basename(source)} is already a ${lang.name} copy`);
  const output = resolve(opts.out ?? outputPathFor(source, lang.code));
  if (samePath(output, source)) throw new Error('the output file must not be the English document itself');
  // The core puts the mark in front of an English block; a document may also mention the mark.
  const markRe = new RegExp(`${escapeRe(lang.untranslatedMark)}(?=[A-Za-z0-9*_\`"'(\\[])`, 'g');
  const hasMark = (text: string) => (text.match(markRe) ?? []).length > 0;
  const en = chunks(readFileSync(source, 'utf8'));
  const hashes = en.map(chunkHash);

  // Translated text of the chunks of the last run, by English hash, as the file holds it now.
  const known = new Map<string, { text: string; failed: boolean }>();
  if (existsSync(output)) {
    const [first, ...rest] = readFileSync(output, 'utf8').replace(/\r\n/g, '\n').split('\n');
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
        oldHashes.forEach((h, i) => known.set(h.replace(/^!/, ''), { text: ja[i], failed: h.startsWith('!') }));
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
  const r: DocResult = { source, output, chunks: en.length, reused: 0, translated: 0, copied: 0, untranslatedMarks: 0, status: 'ok' };
  const failed: boolean[] = [];
  for (let i = 0; i < en.length; i++) {
    const chunk = en[i];
    const old = known.get(hashes[i]);
    // A failed chunk that nobody has corrected since is translated again.
    const retry = old !== undefined && old.failed && (old.text.trim() === chunk.trim() || hasMark(old.text));
    if (old !== undefined && !retry) {
      parts.push(old.text);
      failed.push(false);
      r.reused++;
    } else if (copyAsIs(chunk)) {
      parts.push(chunk);
      failed.push(false);
      r.copied++;
    } else {
      const t = await translate(chunk, cwd);
      const text = t.status === 'ok' || t.status === 'partial' ? t.text : chunk;
      parts.push(text.replace(/\n+$/, ''));
      r.translated++;
      const bad = (t.status !== 'ok' && t.status !== 'skipped') || hasMark(text);
      failed.push(bad);
      if (bad) r.status = 'partial';
    }
    r.untranslatedMarks += (parts[parts.length - 1].match(markRe) ?? []).length;
  }
  const marker = `<!-- solomons-ring: from ${basename(source)}; lang: ${lang.code}; chunks: ${hashes.map((h, i) => (failed[i] ? `!${h}` : h)).join(',')} -->`;
  writeAtomic(output, `${marker}\n${parts.join('\n\n')}\n`);
  return r;
}

export function summary(r: DocResult, lang: DocLanguage): string {
  return (
    `${basename(r.output)}: ${r.chunks} chunks, ${r.translated} translated, ${r.reused} kept from the last run, ${r.copied} copied (code)` +
    (r.untranslatedMarks ? `; ${r.untranslatedMarks} block(s) stayed English with the mark ${lang.untranslatedMark.trim()} — correct them by hand or ask again` : '') +
    '.'
  );
}
