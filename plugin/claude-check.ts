// The separate Claude run of the translation check (DESIGN-translation-check.md version 3, section
// 6). The worker finds Claude Code with the relay that this plugin ships, never with the path that
// a relay reported to the core, and starts it once per check: no tools, no MCP servers, no hooks,
// no plugins, no CLAUDE.md, no saved conversation, in an empty private folder. Claude's raw output
// can hold the account e-mail, so it is never logged, shown or kept: only parsed fields leave here.

import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, posix, win32 } from 'node:path';
import { withoutRuntimeSwitches } from './node-program.ts';
import { withWindowsDefaults } from './windows-env.ts';

/** How to start Claude Code: the program and the arguments before Claude's own (an npm script). */
export interface ClaudeLaunch {
  program: string;
  prefix: string[];
  kind: 'exe' | 'shim';
}

export type FindResult = { ok: true; launch: ClaudeLaunch } | { ok: false; reason: string };

const sameFile = (a: string, b: string) => a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase();

/**
 * Reads the answer of `relay --solomons-ring-find-claude` (`{found, kind, program, target?}`) and
 * refuses everything that is not an absolute path to an existing program: a `.cmd` or `.bat`
 * (cmd.exe would read the arguments), the relay itself, a relative path.
 */
export function launchFrom(answer: unknown, relayExe: string, exists: (p: string) => boolean = existsSync, platform: NodeJS.Platform = process.platform): FindResult {
  const { isAbsolute } = platform === 'win32' ? win32 : posix;
  const a = answer as { found?: unknown; kind?: unknown; program?: unknown; target?: unknown } | null;
  if (!a || a.found !== true || typeof a.program !== 'string') return { ok: false, reason: 'claude-not-found' };
  const program = a.program;
  const target = typeof a.target === 'string' ? a.target : undefined;
  for (const p of [program, ...(target ? [target] : [])]) {
    if (!isAbsolute(p) || !exists(p)) return { ok: false, reason: 'claude-path-invalid' };
    if (/^\.(cmd|bat)$/i.test(extname(p))) return { ok: false, reason: 'claude-path-invalid' };
    if (sameFile(p, relayExe)) return { ok: false, reason: 'claude-is-relay' };
  }
  return { ok: true, launch: { program, prefix: target ? [target] : [], kind: a.kind === 'shim' ? 'shim' : 'exe' } };
}

/** Asks the shipped relay where Claude Code is. A cancel of the check ends the question too. */
export function findClaudeLaunch(relayExe: string, signal?: AbortSignal): Promise<FindResult> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ ok: false, reason: 'cancelled' });
    if (!existsSync(relayExe)) return resolve({ ok: false, reason: 'relay-missing' });
    execFile(relayExe, ['--solomons-ring-find-claude'], { timeout: 5000, windowsHide: true, signal }, (err, stdout) => {
      if (signal?.aborted) return resolve({ ok: false, reason: 'cancelled' });
      if (err) return resolve({ ok: false, reason: 'relay-error' });
      try {
        resolve(launchFrom(JSON.parse(String(stdout ?? '').trim()), relayExe));
      } catch {
        resolve({ ok: false, reason: 'relay-answer-invalid' });
      }
    });
  });
}

/** The environment of the check run: the worker's, with the standard Windows folders, without our own variables. */
export function checkEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(withWindowsDefaults(withoutRuntimeSwitches(env)))) {
    if (v === undefined || /^SOLOMONS_RING_/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

export interface CheckRunInput {
  launch: ClaudeLaunch;
  model: string;
  system: string;
  prompt: string;
  schema: object;
  timeoutMs: number;
  /** How long a stopped run may take to end before its result comes anyway (default 5 s). */
  graceMs?: number;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
}

export interface CheckRunResult {
  ok: boolean;
  /** A fixed code when not ok: never text from Claude's output. */
  reason?: string;
  structured?: unknown;
  ms: number;
  usage?: { input: number; output: number; cacheWrite: number; cacheRead: number };
  /**
   * Only when a stopped program did not end within the grace time: it may still run. No other
   * check may start before this promise is fulfilled.
   */
  ended?: Promise<void>;
  /** False: Claude never ran, so no tokens were used. */
  started: boolean;
}

/** The arguments after the program (a list: no shell reads them). */
export function checkArgs(launch: ClaudeLaunch, model: string, system: string, schema: object): string[] {
  return [
    ...launch.prefix,
    '-p',
    '--output-format', 'json',
    '--model', model,
    '--tools', '',
    '--strict-mcp-config',
    '--safe-mode',
    '--no-session-persistence',
    '--permission-prompts', 'none',
    '--system-prompt', system,
    '--json-schema', JSON.stringify(schema),
  ];
}

const MAX_OUTPUT = 1024 * 1024;

/** A token number of the answer; anything else counts as 0. */
const tokens = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

/** Reads only the fields that a check needs from Claude's JSON answer. */
export function parseAnswer(text: string): Omit<CheckRunResult, 'ms' | 'started'> {
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'answer-not-json' };
  }
  const u = j?.usage;
  const usage = u
    ? { input: tokens(u.input_tokens), output: tokens(u.output_tokens), cacheWrite: tokens(u.cache_creation_input_tokens), cacheRead: tokens(u.cache_read_input_tokens) }
    : undefined;
  if (j?.is_error === true || (j?.subtype && j.subtype !== 'success')) return { ok: false, reason: 'claude-error', usage };
  if (j?.structured_output === undefined || j.structured_output === null) return { ok: false, reason: 'no-structured-output', usage };
  return { ok: true, structured: j.structured_output, usage };
}

type Answer = Omit<CheckRunResult, 'ms' | 'started'>;

const KILL_GRACE_MS = 5000;

/**
 * Starts one check run and waits for its end. A run that is stopped (cancel, timeout, too much
 * output) answers when the program has ended, so that its folder can be removed (Windows keeps
 * the working folder of a running program). After `graceMs` the answer comes anyway, with
 * `ended`. An already cancelled run starts nothing.
 */
export async function runCheck(input: CheckRunInput, start: typeof spawn = spawn): Promise<CheckRunResult> {
  const t0 = Date.now();
  const timed = (a: Answer, started = a.reason !== 'start-failed'): CheckRunResult => ({ ...a, started, ms: Date.now() - t0 });
  if (input.signal?.aborted) return timed({ ok: false, reason: 'cancelled' }, false);
  let dir: string;
  try {
    dir = mkdtempSync(join(tmpdir(), 'solomons-ring-check-'));
  } catch {
    return timed({ ok: false, reason: 'no-temp-folder' }, false);
  }
  // Nothing private is in the folder: a folder that cannot be removed is no reason to fail.
  const clean = () => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  const answer = await runIn(dir, input, start);
  if (answer.ended) return timed({ ...answer, ended: answer.ended.then(clean) });
  await clean();
  return timed(answer);
}

function runIn(dir: string, input: CheckRunInput, start: typeof spawn): Promise<Answer> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = start(input.launch.program, checkArgs(input.launch, input.model, input.system, input.schema), {
        cwd: dir,
        env: checkEnv(input.env ?? process.env),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      return resolve({ ok: false, reason: 'start-failed' });
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    /** Why the run was stopped early; it wins over everything that the program still says. */
    let stopped: string | undefined;
    let timer: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    let settled = false;
    const kill = () => {
      try {
        child.kill();
      } catch {
        // Not ended by this attempt; the next one follows after the grace time.
      }
    };
    const settle = (a: Answer) => {
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      input.signal?.removeEventListener('abort', onAbort);
      resolve(a);
    };
    const stop = (reason: string) => {
      // An event after the end (a late error) must not start the grace time again.
      if (stopped || settled) return;
      stopped = reason;
      const graceMs = input.graceMs ?? KILL_GRACE_MS;
      grace = setTimeout(() => {
        // Nothing more goes to the program or comes from it, and it does not keep the worker.
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        // It ended, only its pipes stayed open (another program holds them).
        if (typeof child.exitCode === 'number' || typeof child.signalCode === 'string') return settle({ ok: false, reason });
        // It still runs: the answer comes now, and the attempts to end it go on.
        const ended = new Promise<void>((resolveEnded) => {
          const again = setInterval(kill, graceMs);
          again.unref();
          const over = () => {
            clearInterval(again);
            resolveEnded();
          };
          child.once('exit', over);
          child.once('close', over);
        });
        settle({ ok: false, reason, ended });
      }, graceMs);
      kill();
    };
    const onAbort = () => stop('cancelled');
    timer = setTimeout(() => stop('timeout'), input.timeoutMs);
    input.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (d: Buffer) => {
      if (stopped) return;
      bytes += d.length;
      if (bytes > MAX_OUTPUT) return stop('answer-too-large');
      chunks.push(d);
    });
    // Read and drop: stderr can hold private text.
    child.stderr?.on('data', () => {});
    // Without a process id the program never started, so no `close` has to follow.
    child.on('error', () => (child.pid === undefined ? settle({ ok: false, reason: stopped ?? 'start-failed' }) : stop('claude-error')));
    child.on('close', (code) => {
      if (stopped) return settle({ ok: false, reason: stopped });
      // Decoded once: a character may be split between two chunks.
      const parsed = parseAnswer(Buffer.concat(chunks).toString('utf8'));
      if (code !== 0 && parsed.ok) return settle({ ok: false, reason: 'claude-exit', usage: parsed.usage });
      settle(code !== 0 && parsed.reason === 'answer-not-json' ? { ok: false, reason: 'claude-exit' } : parsed);
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input.prompt);
  });
}
