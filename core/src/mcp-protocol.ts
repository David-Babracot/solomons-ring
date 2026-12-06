// The MCP side of the document tool, shared by the stdio server (`mcp.ts`, for agents outside
// Orca) and the HTTP endpoint `/mcp` of the core (step 3, declared in the plugin manifest).
//
// One tool, `translate_document`. The two entrances differ in what they accept:
// - stdio runs as the agent's own process: relative paths (against the agent's working
//   directory) and an `out` file are allowed.
// - HTTP is a shared service on 127.0.0.1 that Orca's manifest cannot give a token (a `url`
//   server has no headers). It accepts only an absolute path (or a relative one with an absolute
//   `cwd`) to an existing `.md` file, and writes only beside it (`name.<code>.md`); no `out`.
//   So a caller learns nothing but counts, and can only make or refresh a translated copy.
//   Since the review after step 4: only local paths (no network share: Windows would send the
//   user's credentials to it), the real target of a link must be a local `.md` file too, a file
//   that the tool did not write is never overwritten (even with `force`), and a missing file gets
//   the same answer as a refused one.

import { existsSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, resolve } from 'node:path';
import { summary, translateDocument, type ChunkTranslator, type DocLanguage } from './doc.ts';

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
  return {
    name: 'translate_document',
    description:
      `Write a ${lang.name} copy of an English Markdown document with the local translator, beside it: name.md -> name.${lang.code}.md. ` +
      'Run it again after you change the English document: only new or changed paragraphs are translated, and corrections by hand ' +
      `in unchanged paragraphs of the ${lang.name} file are kept. It refuses to overwrite a ${lang.name} file that it did not write, unless force is true. ` +
      `Long documents can take minutes. The result lists blocks that stayed English (marked ${lang.untranslatedMark.trim()}).`,
    inputSchema: { type: 'object', properties, required: ['path'] },
  };
}

const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

/**
 * A local path: on Windows a drive letter (`C:\...`), never a network or device path
 * (`\\server\share`, `//server/share`, `\\?\...`): touching one makes Windows connect to that
 * server with the user's credentials (review after step 4). Elsewhere one leading slash.
 */
export function localPath(p: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') return /^[A-Za-z]:[\\/]/.test(p) && !p.includes('\0');
  return p.startsWith('/') && !p.startsWith('//') && !p.includes('\0');
}

const NOT_FOUND = 'not an existing local Markdown file (.md)';

/** The source file of an HTTP call, or the reason why it is refused. */
export function httpSource(args: any): { path: string } | { error: string } {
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
  try {
    if (!existsSync(path) || !statSync(path).isFile()) return { error: NOT_FOUND };
    // A link may lead elsewhere: the real target must be a local .md file too.
    const real = realpathSync.native(path);
    if (!localPath(real) || extname(real).toLowerCase() !== '.md') return { error: NOT_FOUND };
  } catch {
    return { error: NOT_FOUND };
  }
  return { path };
}

export interface ToolContext {
  entrance: Entrance;
  /** The language of the core that translates (asked once per call). */
  language: () => Promise<DocLanguage>;
  translator: (lang: DocLanguage) => ChunkTranslator;
  /** Called before the run, e.g. to start the core. */
  prepare?: () => Promise<void>;
}

/** Runs of the same output file at the same time would overwrite each other: one at a time. */
const running = new Set<string>();

export async function callTool(name: string, args: any, ctx: ToolContext): Promise<ToolResult> {
  if (name !== 'translate_document') return fail(`unknown tool: ${name}`);
  let source: string;
  let out: string | undefined;
  if (ctx.entrance === 'http') {
    const s = httpSource(args);
    if ('error' in s) return fail(s.error);
    source = s.path;
  } else {
    if (typeof args?.path !== 'string') return fail('path is required');
    source = args.path;
    out = typeof args.out === 'string' ? args.out : undefined;
  }
  const key = resolve(out ?? source).toLowerCase();
  if (running.has(key)) return fail('this document is being translated now; wait for that run to end');
  running.add(key);
  try {
    await ctx.prepare?.();
    const lang = await ctx.language();
    const r = await translateDocument(source, ctx.translator(lang), lang, { out, force: args?.force === true, keepForeign: ctx.entrance === 'http' });
    return { content: [{ type: 'text', text: `${summary(r, lang)}\nOutput: ${r.output}` }], isError: false };
  } catch (e) {
    return fail((e as Error).message);
  } finally {
    running.delete(key);
  }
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
