// The MCP side of the document tool, shared by the stdio server (`mcp.ts`, for agents outside
// Orca) and the HTTP endpoint `/mcp` of the core (step 3, declared in the plugin manifest).
//
// One tool, `translate_document`. The two entrances differ in what they accept:
// - stdio runs as the agent's own process: relative paths (against the agent's working
//   directory) and an `out` file are allowed.
// - HTTP is a shared service on 127.0.0.1 that Orca's manifest cannot give a token (a `url`
//   server has no headers). Without the token it serves only documents that an agent of Orca works
//   with or that the user allowed (`doc-access.ts`, core 0.21.0). It accepts only an absolute path (or a relative one with an absolute
//   `cwd`) to an existing `.md` file, and writes only beside it (`name.<code>.md`); no `out`.
//   So a caller learns nothing but counts, and can only make or refresh a translated copy.
//   Since the review after step 4: only local paths (no network share: Windows would send the
//   user's credentials to it), the real target of a link must be a local `.md` file too, a file
//   that the tool did not write is never overwritten (even with `force`), and a missing file gets
//   the same answer as a refused one.

import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, resolve } from 'node:path';
import { localPath, realOf, type DocAccess } from './doc-access.ts';
import { summary, translateDocument, type ChunkTranslator, type DocLanguage } from './doc.ts';

export { localPath };

export const MCP_VERSION = '0.2.0';

/** Protocol versions this server knows; the newest is offered when the client asks for another. */
const PROTOCOLS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export type Entrance = 'stdio' | 'http';

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export function toolDefinition(lang: DocLanguage, entrance: Entrance) {
  const http = entrance === 'http';
  const properties: Record<string, unknown> = {
    path: {
      type: 'string',
      description: http
        ? 'The English Markdown file (.md): an absolute path, or a path relative to cwd.'
        : 'The English Markdown file, absolute or relative to the working directory.',
    },
  };
  if (http) properties.cwd = { type: 'string', description: 'Your working directory (absolute). Needed only when path is relative.' };
  else properties.out = { type: 'string', description: `Optional output file. Default: the same name with .${lang.code} before the extension.` };
  properties.force = {
    type: 'boolean',
    description: http
      ? `Translate again although the ${lang.name} file of this tool was written for another language or its blank lines were changed by hand. Corrections by hand in it are lost. A file that this tool did not write is never overwritten here.`
      : `Overwrite a ${lang.name} file that this tool did not write. Corrections by hand in it are lost.`,
  };
  properties.cancel = { type: 'boolean', description: 'Stop the translation of this document that still runs or waits. Nothing is written.' };
  return {
    name: 'translate_document',
    description:
      `Write a ${lang.name} copy of an English Markdown document with the local translator, beside it: name.md -> name.${lang.code}.md. ` +
      'Run it again after you change the English document: only new or changed paragraphs are translated, and corrections by hand ' +
      `in unchanged paragraphs of the ${lang.name} file are kept. It refuses to overwrite a ${lang.name} file that it did not write, unless force is true. ` +
      'A long document continues in the background: when the answer says that it is not finished yet, call the tool again with the same arguments. ' +
      `The result lists blocks that stayed English (marked ${lang.untranslatedMark.trim()}).`,
    inputSchema: { type: 'object', properties, required: ['path'] },
  };
}

const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

const NOT_FOUND = 'not an existing local Markdown file (.md)';

/** The path that an HTTP call names, checked without a look at the disk. */
export function askedPath(args: any): { path: string } | { error: string } {
  if (typeof args?.path !== 'string' || !args.path.trim()) return { error: 'path is required' };
  if (args.out !== undefined) return { error: 'out is not accepted here: the copy is always written beside the source (name.<language>.md)' };
  let path = args.path.trim();
  if (!isAbsolute(path)) {
    if (typeof args.cwd !== 'string' || !isAbsolute(args.cwd)) return { error: 'path must be absolute, or cwd must be your absolute working directory' };
    if (!localPath(args.cwd)) return { error: 'cwd must be a local folder (a drive letter, no network path)' };
    path = resolve(args.cwd, path);
  }
  // Checked before the file system is touched.
  if (!localPath(path)) return { error: 'path must be a local file (a drive letter, no network path)' };
  path = resolve(path);
  if (extname(path).toLowerCase() !== '.md') return { error: 'only Markdown files (.md) are translated' };
  return { path };
}

/** The source file of an HTTP call, or the reason why it is refused. `real`: the target of a link. */
export function httpSource(args: any): { path: string; real: string } | { error: string } {
  const asked = askedPath(args);
  if ('error' in asked) return asked;
  const { path } = asked;
  let real: string;
  try {
    if (!existsSync(path) || !statSync(path).isFile()) return { error: NOT_FOUND };
    // A link may lead elsewhere: the real target must be a local .md file too.
    real = realpathSync.native(path);
    if (!localPath(real) || extname(real).toLowerCase() !== '.md') return { error: NOT_FOUND };
  } catch {
    return { error: NOT_FOUND };
  }
  return { path, real };
}

export interface ToolContext {
  entrance: Entrance;
  /** The documents that a caller without the token may have translated; none: all (with the token). */
  access?: DocAccess;
  /** The language of the core that translates (asked once per call). */
  language: () => Promise<DocLanguage>;
  translator: (lang: DocLanguage) => ChunkTranslator;
  /** Called before the run, e.g. to start the core. */
  prepare?: () => Promise<void>;
  /** How long a call waits for the result (default `WAIT_MS`). */
  waitMs?: number;
  /** How long one run may take (default `RUN_MS`). */
  runMs?: number;
}

/**
 * Long documents (core 0.20.0). Clients give up on a tool call after about a minute, so a call
 * answers after `WAIT_MS` at the latest; the run continues, and the next call for the same file
 * waits for it. One document is translated at a time, in the order of the calls. A result that no
 * call has seen yet is kept for a while. When the process ends, the run ends without writing; the
 * finished pieces are in the cache of the core.
 */
export const WAIT_MS = 45_000;
const KEEP_MS = 10 * 60_000;
/** One run ends after this time, so that one document never blocks the others for hours. */
export const RUN_MS = 30 * 60_000;
const MAX_JOBS = 20;

/** Results that no call has seen; the oldest leave first. */
const MAX_FINISHED = 50;

interface Job {
  id: string;
  path: string;
  stop: AbortController;
  running: boolean;
  force: boolean;
  /** The state of the source when the job was made. */
  source: string;
  promise: Promise<ToolResult>;
  progress?: { done: number; total: number };
  /** `output`: the file and its state after the run. */
  finished?: { at: number; result: ToolResult; output?: { path: string; state: string } };
}

const jobs = new Map<string, Job>();
let line: Promise<unknown> = Promise.resolve();

/** Changes when the file changes, appears or disappears. */
const fileState = (path: string): string => {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return 'none';
  }
};

/** Not an error for the caller: the same document is translated again. */
class Restarted extends Error {}
const RESTARTED = 'The document changed during its translation, so the translation started again with the new text. Call translate_document again with the same arguments to wait for the result.';
const CANCELLED = 'the translation of this document was cancelled; nothing was written, and the finished parts are stored for the next run';

export interface DocumentRun {
  id: string;
  name: string;
  folder: string;
  /** False: it waits for another document. */
  running: boolean;
  done: number;
  total: number;
}

/** The documents that are translated or wait now, for the panel. */
export function documentRuns(): DocumentRun[] {
  return [...jobs.values()]
    .filter((j) => !j.finished && !j.stop.signal.aborted)
    .map((j) => ({ id: j.id, name: basename(j.path), folder: dirname(j.path), running: j.running, done: j.progress?.done ?? 0, total: j.progress?.total ?? 0 }));
}

/** Stops a run by its id, or all of them. The number of stopped runs. */
export function cancelDocuments(id?: string): number {
  let n = 0;
  for (const [key, j] of jobs) {
    if (j.finished || j.stop.signal.aborted || (id !== undefined && j.id !== id)) continue;
    j.stop.abort(new Error(CANCELLED));
    // The next call for this document is a new run.
    jobs.delete(key);
    n++;
  }
  return n;
}

export async function callTool(name: string, args: any, ctx: ToolContext): Promise<ToolResult> {
  if (name !== 'translate_document') return fail(`unknown tool: ${name}`);
  // One limit for the permission, the preparation and the wait.
  const deadline = Date.now() + (ctx.waitMs ?? WAIT_MS);
  let source: string;
  let out: string | undefined;
  if (ctx.entrance === 'http') {
    const asked = askedPath(args);
    if ('error' in asked) return fail(asked.error);
    // First the permission, then the look at the disk. From here on the real path is used, so a link
    // that changes later leads nowhere else; the copy then lies beside the real file.
    let real = asked.path;
    if (ctx.access) {
      const allowed = await ctx.access.check(asked.path, deadline);
      if (allowed === undefined) {
        ctx.access.refuse(asked.path);
        return fail(ctx.access.refused);
      }
      real = allowed;
    }
    const s = httpSource({ path: real });
    if ('error' in s) return fail(s.error);
    source = s.path;
  } else {
    if (typeof args?.path !== 'string') return fail('path is required');
    source = resolve(args.path);
    out = typeof args.out === 'string' ? resolve(args.out) : undefined;
  }
  const force = args?.force === true;
  let lang: DocLanguage;
  try {
    await ctx.prepare?.();
    lang = await ctx.language();
  } catch (e) {
    return fail((e as Error).message);
  }
  // From here to the wait nothing is awaited, so two calls cannot start the same run.
  // The real paths, exactly: two names of one file are one run, `Notes.md` and `notes.md` may be two files.
  const key = JSON.stringify([realOf(source), out ? realOf(out) : '', lang.code]);
  if (args?.cancel === true) {
    const running = jobs.get(key);
    const stopped = running && !running.finished ? cancelDocuments(running.id) : 0;
    return { content: [{ type: 'text', text: stopped ? 'Cancelled. Nothing was written.' : 'No translation of this document runs or waits.' }], isError: false };
  }
  for (const [k, j] of jobs) if (j.finished && Date.now() - j.finished.at > KEEP_MS) jobs.delete(k);
  let job = jobs.get(key);
  if (job?.finished) {
    jobs.delete(key);
    // The answer of a run that ended after its last call, as long as both files are as it left them.
    const o = job.finished.output;
    if (job.force === force && job.source === fileState(source) && (!o || o.state === fileState(o.path))) return job.finished.result;
    job = undefined;
  }
  if (job && job.source !== fileState(source)) {
    if (job.running) {
      // The run translates a text that is no longer there: it ends, and the new text starts.
      job.stop.abort(new Restarted(RESTARTED));
      jobs.delete(key);
      job = undefined;
    } else {
      // It waits and has read nothing yet.
      job.source = fileState(source);
    }
  }
  if (job && job.force !== force) return fail('this document is being translated now; wait for that run to end');
  if (!job) {
    if ([...jobs.values()].filter((j) => !j.finished).length >= MAX_JOBS) return fail('too many documents wait for their translation; try again later');
    job = start(source, out, force, key, ctx);
  }
  const current = job;
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race([current.promise, new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), Math.max(0, deadline - Date.now()))))]);
  clearTimeout(timer);
  if (result) {
    if (jobs.get(key) === current) jobs.delete(key);
    return result;
  }
  const p = current.progress;
  const text =
    `Not finished yet: ${p ? `${p.done} of ${p.total} chunks are done` : 'the document waits for another one'}. The translation continues in the background, and the file is not written yet. ` +
    'Call translate_document again with the same arguments to wait for the result.';
  return { content: [{ type: 'text', text }], isError: false };
}

const denied = () => {
  throw new Error('the document was moved or replaced, or its permission was taken back; it is not translated');
};

function start(source: string, out: string | undefined, force: boolean, key: string, ctx: ToolContext): Job {
  const job: Job = { id: randomUUID(), path: source, stop: new AbortController(), running: false, force, source: fileState(source), promise: Promise.resolve(fail('not started')) };
  let output: string | undefined;
  const run = async (): Promise<ToolResult> => {
    const limit = ctx.runMs ?? RUN_MS;
    const timer = setTimeout(
      () => job.stop.abort(new Error(`the translation was stopped after ${Math.round(limit / 60_000)} minutes, so that other documents can go on; nothing was written. The finished parts are stored: call the tool again to continue`)),
      limit,
    );
    timer.unref();
    job.running = true;
    try {
      job.stop.signal.throwIfAborted();
      const lang = await ctx.language();
      const onProgress = (done: number, total: number) => void (job.progress = { done, total });
      const verify = ctx.access ? () => void (ctx.access!.still(source) || denied()) : undefined;
      const r = await translateDocument(source, ctx.translator(lang), lang, { verify, out, force, keepForeign: ctx.entrance === 'http', onProgress, signal: job.stop.signal });
      output = r.output;
      return { content: [{ type: 'text', text: `${summary(r, lang)}\nOutput: ${r.output}` }], isError: false };
    } catch (e) {
      return fail((e as Error).message);
    } finally {
      clearTimeout(timer);
      job.running = false;
    }
  };
  const ran = line.then(run);
  // A stopped document answers at once, also while it still waits for another one.
  const stopped = new Promise<ToolResult>((done) => {
    job.stop.signal.addEventListener('abort', () => {
      const why = job.stop.signal.reason as Error;
      done(why instanceof Restarted ? { content: [{ type: 'text', text: why.message }], isError: false } : fail(why.message));
    });
  });
  job.promise = Promise.race([stopped, ran]).then((result) => {
    job.finished = { at: Date.now(), result, ...(output ? { output: { path: output, state: fileState(output) } } : {}) };
    const finished = [...jobs].filter(([, j]) => j.finished);
    for (const [k] of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED))) jobs.delete(k);
    return result;
  });
  line = ran;
  jobs.set(key, job);
  return job;
}

/**
 * Answers one JSON-RPC message. Returns undefined for a notification (no answer is sent).
 * `toolLang` is the language that the tool description names.
 */
export async function handleRpc(msg: any, toolLang: DocLanguage, ctx: ToolContext): Promise<object | undefined> {
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } };
  }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return undefined;
  try {
    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'solomons-ring', version: MCP_VERSION },
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: [toolDefinition(toolLang, ctx.entrance)] } };
      case 'tools/call':
        return { jsonrpc: '2.0', id, result: await callTool(params?.name, params?.arguments, ctx) };
      default:
        // Includes `server/discover` of newer clients: they fall back to `initialize`.
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
    }
  } catch (e) {
    return { jsonrpc: '2.0', id, error: { code: -32603, message: (e as Error).message } };
  }
}
