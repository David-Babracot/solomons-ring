// The dictionary has two layers (HANDOVER.md 8.5): a common file per target language in the core
// folder (`core/languages/<code>/glossary.txt`), and a project file that the core finds from the
// working directory upward: `.solomons-ring/glossary.<code>.txt`, or `.solomons-ring/glossary.txt`.
// The project entry wins. The core uses a project file only for the folders in the setting
// `trustedProjects` (review after step 4: a repository could steer the translation).
//
// File format, one item per line:
//   # a comment
//   context: A sentence about the project. Several context lines are joined.
//   English word = word in the target language  # optional note with the date and the reason
// An entry whose two sides are equal keeps the name unchanged.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

export interface Entry {
  en: string;
  /** The word in the target language. */
  target: string;
}

export interface Glossary {
  entries: Entry[];
  context: string;
  /** Files that made this glossary, for the cache key and for diagnostics. */
  files: string[];
}

interface Parsed {
  entries: Entry[];
  context: string;
  mtimeMs: number;
}

const projectFiles = (code: string) => [join('.solomons-ring', `glossary.${code}.txt`), join('.solomons-ring', 'glossary.txt')];
const parsedCache = new Map<string, Parsed>();

export function parseGlossary(text: string): { entries: Entry[]; context: string } {
  const entries: Entry[] = [];
  const context: string[] = [];
  for (const raw of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const ctx = /^context\s*:\s*(.*)$/i.exec(line);
    if (ctx) {
      if (ctx[1]) context.push(ctx[1]);
      continue;
    }
    const body = line.split(/\s+#\s/)[0];
    const eq = body.indexOf('=');
    if (eq <= 0) continue;
    const en = body.slice(0, eq).trim();
    const target = body.slice(eq + 1).trim();
    if (en && target) entries.push({ en, target });
  }
  return { entries, context: context.join(' ') };
}

function load(path: string): Parsed | undefined {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    parsedCache.delete(path);
    return undefined;
  }
  const hit = parsedCache.get(path);
  if (hit && hit.mtimeMs === mtimeMs) return hit;
  const parsed = { ...parseGlossary(readFileSync(path, 'utf8')), mtimeMs };
  parsedCache.set(path, parsed);
  return parsed;
}

export function findProjectFile(cwd: string | undefined, code: string): string | undefined {
  if (!cwd) return undefined;
  let dir = cwd;
  for (let i = 0; i < 64; i++) {
    for (const name of projectFiles(code)) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
  return undefined;
}

/** True when `dir` is `root` or a folder below it (Windows: case is ignored). */
export function isInside(dir: string, root: string): boolean {
  const norm = (p: string) => {
    const r = resolve(p).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const d = norm(dir);
  const r = norm(root);
  return d === r || d.startsWith(r + sep);
}

/**
 * `trusted`: the project folders whose glossary may be used (setting `trustedProjects`). A project
 * glossary goes into the translator's prompt, so a repository from elsewhere could steer the
 * translation (review after step 4). Undefined: every project (the document command and tests).
 */
export function glossaryFor(commonPath: string, cwd: string | undefined, code: string, trusted?: string[]): Glossary {
  const files: string[] = [];
  const byKey = new Map<string, Entry>();
  let context = '';
  const common = load(commonPath);
  if (common) {
    files.push(commonPath);
    for (const e of common.entries) byKey.set(e.en.toLowerCase(), e);
  }
  const found = findProjectFile(cwd, code);
  // The project is the folder that holds `.solomons-ring`.
  const projectPath = found && (trusted === undefined || trusted.some((t) => isInside(dirname(dirname(found)), t))) ? found : undefined;
  const project = projectPath ? load(projectPath) : undefined;
  if (project && projectPath) {
    files.push(projectPath);
    for (const e of project.entries) byKey.set(e.en.toLowerCase(), e);
    context = project.context;
  }
  return { entries: [...byKey.values()], context, files };
}

const patternCache = new Map<string, RegExp>();

function patternOf(en: string): RegExp {
  let re = patternCache.get(en);
  if (!re) {
    const escaped = en.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    // Case is ignored, and a plural ending is allowed.
    re = new RegExp(`(?<![A-Za-z0-9])${escaped}(?:s|es)?(?![A-Za-z0-9])`, 'i');
    patternCache.set(en, re);
  }
  return re;
}

/** The entries whose English word appears in the text. A longer entry hides a shorter one
 * that it contains ("status bar" hides "bar"). */
export function select(entries: Entry[], text: string): Entry[] {
  const hits = entries.filter((e) => patternOf(e.en).test(text));
  hits.sort((a, b) => b.en.length - a.en.length);
  const out: Entry[] = [];
  for (const e of hits) {
    const inner = out.some((o) => o.en.toLowerCase().includes(e.en.toLowerCase()) && o.target.includes(e.target));
    if (!inner) out.push(e);
  }
  return out.sort((a, b) => (a.en < b.en ? -1 : a.en > b.en ? 1 : 0));
}
