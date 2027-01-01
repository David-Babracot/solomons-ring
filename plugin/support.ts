// Helpers of the setup panel that need the worker's Node: the clipboard (a components panel has
// none), the scan for local translator servers, the version of the relay copy, and the
// diagnostics text (versions, settings, recent events; never conversation text).

import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

/** The clipboard program of the system, how it wants its text, and its environment. */
function clipboard(text: string, env: Record<string, string | undefined>): { program: string; input: Buffer; env: Record<string, string | undefined> } | null {
  if (process.platform === 'win32') {
    const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? 'C:\\Windows';
    // UTF-16 with a byte order mark keeps any script.
    return { program: join(root, 'System32', 'clip.exe'), input: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]), env };
  }
  if (process.platform === 'darwin') {
    // Orca's workers have no locale, and pbcopy then reads its input as Mac Roman.
    return { program: '/usr/bin/pbcopy', input: Buffer.from(text, 'utf8'), env: { ...env, LC_ALL: 'en_US.UTF-8' } };
  }
  return null;
}

/** Puts text on the clipboard (`clip.exe` on Windows, `pbcopy` on macOS). */
export function copyToClipboard(text: string, env: Record<string, string | undefined> = process.env): Promise<void> {
  return new Promise((resolve, reject) => {
    const c = clipboard(text, env);
    if (!c) return reject(new Error('the clipboard is supported on Windows and macOS only'));
    const name = basename(c.program);
    const child = spawn(c.program, [], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], env: c.env });
    // The program must not hold the panel's buttons, and a broken pipe must not end the worker.
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${name} did not finish within 5 s`));
    }, 5000);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${name} ended with ${code}`));
    });
    child.stdin.on('error', () => {
      // The exit handler reports the result.
    });
    child.stdin.end(c.input);
  });
}

export interface FoundServer {
  name: string;
  baseUrl: string;
  models: string[];
}

/** The usual ports of local servers with the OpenAI API. */
export const KNOWN_SERVERS: { name: string; baseUrl: string }[] = [
  { name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
  { name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1' },
  { name: 'llama.cpp (llama-server)', baseUrl: 'http://127.0.0.1:8080/v1' },
  { name: 'vLLM', baseUrl: 'http://127.0.0.1:8000/v1' },
];

/** Asks each known port for `/models`; the servers that answer, with their model names. */
export async function scanServers(fetchFn: typeof fetch = fetch, known = KNOWN_SERVERS): Promise<FoundServer[]> {
  const found = await Promise.all(
    known.map(async (s): Promise<FoundServer | null> => {
      try {
        const r = await fetchFn(`${s.baseUrl}/models`, { signal: AbortSignal.timeout(1500), redirect: 'error' });
        if (!r.ok) return null;
        const json: any = await r.json();
        const models = Array.isArray(json?.data) ? json.data.map((m: any) => String(m?.id ?? '')).filter(Boolean) : [];
        return { ...s, models };
      } catch {
        return null;
      }
    }),
  );
  return found.filter((s): s is FoundServer => s !== null);
}

/** The version that a relay program prints, or null. */
export function relayVersion(exe: string, timeout = 3000): Promise<string | null> {
  return new Promise((resolve) => {
    if (!existsSync(exe)) return resolve(null);
    execFile(exe, ['--solomons-ring-relay-version'], { timeout, windowsHide: true }, (err, stdout) => {
      const v = String(stdout ?? '').trim();
      resolve(err || !/^\d+\.\d+\.\d+/.test(v) ? null : v);
    });
  });
}

export interface FoundClaude {
  found: boolean;
  /** `exe`: claude.exe; `shim`: the target of an npm or pnpm claude.cmd. */
  kind?: string;
  /** For display: the script of an npm installation, else the program. */
  program?: string;
  /** The program to start and, for an npm installation, the script that it runs (plugin 0.7.0). */
  exe?: string;
  target?: string;
}

/** What the relay copy would start as Claude Code (relay 0.8.0 and newer), or null. */
export function findClaude(exe: string): Promise<FoundClaude | null> {
  return new Promise((resolve) => {
    if (!existsSync(exe)) return resolve(null);
    execFile(exe, ['--solomons-ring-find-claude'], { timeout: 5000, windowsHide: true }, (err, stdout) => {
      try {
        const v = JSON.parse(String(stdout ?? '').trim());
        resolve(
          !err && typeof v?.found === 'boolean'
            ? { found: v.found, kind: v.kind, program: v.target ?? v.program, ...(typeof v.program === 'string' ? { exe: v.program } : {}), ...(typeof v.target === 'string' ? { target: v.target } : {}) }
            : null,
        );
      } catch {
        resolve(null);
      }
    });
  });
}

const TAIL_BYTES = 64 * 1024;

/** The lines in the last 64 KB of a file (without the first one when it is cut), or null. */
function tailLines(file: string): string[] | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const from = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - from);
    const read = readSync(fd, buf, 0, buf.length, from);
    const lines = buf.toString('utf8', 0, read).split(/\r?\n/);
    if (from > 0) lines.shift();
    return lines.filter((l) => l.trim() !== '');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The last `n` lines of a log, or a note that it is missing. Only the end of the file is read;
 * a log that was just rotated is filled up from its older part (`<file>.1`).
 */
export function lastLines(file: string, n: number): string {
  let lines = tailLines(file);
  if (lines === null || lines.length < n) {
    const older = tailLines(`${file}.1`);
    if (older) lines = [...older, ...(lines ?? [])];
  }
  return lines === null ? `(no file ${file})` : lines.slice(-n).join('\n');
}

export interface DiagnosticsInput {
  pluginVersion: string;
  hostApi: string;
  coreVersion: string;
  relayCopy: { path: string; version: string | null; install: string };
  health: unknown;
  pluginState: unknown;
  settingsFile: string;
  dataDir: string;
}

/** Settings keys whose values the diagnostics show; other keys appear by name only. */
const SHOWN_TOP = ['port', 'language', 'glossary', 'coreIdleMs', 'maxPieceChars', 'auth', 'cacheMaxEntries', 'remoteAllowed', 'trustedProjects'];
const SHOWN_BACKEND = ['type', 'server', 'model', 'modelId', 'port', 'scanPorts', 'needFreeMiB', 'draftModel', 'draftMax', 'draftExtraMiB', 'idleMs', 'apiKeyEnv', 'maxConcurrency', 'timeoutMs'];

/** A URL without anything that could hold a secret: scheme, host, port and path only. */
function plainUrl(v: unknown): string {
  try {
    const u = new URL(String(v));
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return '(not a URL)';
  }
}

/**
 * The settings for a bug report, from an allowlist (review after step 4): a value is shown only
 * for known keys; URLs lose user names, queries and fragments; `extraBody` shows its field names
 * only; any other key shows its name only. A key put into the file by mistake never appears.
 */
export function settingsForReport(text: string): string {
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    return '(the settings file is not valid JSON)';
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return '(the settings file is not a JSON object)';
  const out: Record<string, unknown> = {};
  const other: string[] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (SHOWN_TOP.includes(k)) out[k] = v;
    else if (k !== 'backend') other.push(k);
  }
  const b = (raw as Record<string, unknown>).backend;
  if (typeof b === 'object' && b !== null && !Array.isArray(b)) {
    const ob: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(b as Record<string, unknown>)) {
      if (SHOWN_BACKEND.includes(k)) ob[k] = v;
      else if (k === 'baseUrl' || k === 'url') ob[k] = plainUrl(v);
      else if (k === 'extraBody' && typeof v === 'object' && v !== null) ob[k] = `fields: ${Object.keys(v).join(', ') || '-'}`;
      else other.push(`backend.${k}`);
    }
    out.backend = ob;
  }
  if (other.length) out['(other keys, values not shown)'] = other;
  return JSON.stringify(out, null, 2);
}

/**
 * The user's home folder becomes `%USERPROFILE%`, on macOS `~` (step 5c): a report on GitHub is public, and
 * the folder holds the user name. Plain paths, forward slashes and the doubled
 * backslashes of JSON are all replaced; case is ignored, as Windows does.
 */
export function hideHome(text: string, home: string, shown = process.platform === 'win32' ? '%USERPROFILE%' : '~'): string {
  const h = home.replace(/[\\/]+$/, '');
  if (h.length < 4) return text;
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const forms = [h, h.replace(/\\/g, '/'), h.replace(/\\/g, '\\\\')];
  let out = text;
  for (const f of forms) out = out.replace(new RegExp(esc(f), 'gi'), shown);
  return out;
}

/**
 * Text for a bug report. It holds versions, the settings from an allowlist (`settingsForReport`),
 * the core's health and the last lines of `core.log` and `relay.log`, which hold events and
 * numbers, never conversation text. Paths of this PC stay, but the home folder (with the user
 * name) is shown as `%USERPROFILE%` or `~`.
 */
export function diagnosticsText(d: DiagnosticsInput, home: string = homedir()): string {
  return hideHome(diagnosticsRaw(d), home);
}

function diagnosticsRaw(d: DiagnosticsInput): string {
  let settings: string;
  try {
    settings = settingsForReport(readFileSync(d.settingsFile, 'utf8'));
  } catch {
    settings = '(no settings file)';
  }
  const section = (title: string, body: string) => `## ${title}\n${body}\n`;
  return [
    "# Solomon's Ring diagnostics",
    `time ${new Date().toISOString()}, ${process.platform} ${process.arch}, Node ${process.versions.node}`,
    '',
    section('Versions', `plugin ${d.pluginVersion}, Orca host API ${d.hostApi}, core carried ${d.coreVersion}, relay copy ${d.relayCopy.version ?? 'none'} (${d.relayCopy.install}) at ${d.relayCopy.path}`),
    section('Health of the core', JSON.stringify(d.health ?? 'the core does not answer', null, 2)),
    section('Plugin switches', JSON.stringify(d.pluginState)),
    section(`Settings (${d.settingsFile})`, settings),
    section('core.log (last 40 lines)', lastLines(join(d.dataDir, 'core.log'), 40)),
    section('relay.log (last 40 lines)', lastLines(join(d.dataDir, 'relay.log'), 40)),
  ].join('\n');
}
