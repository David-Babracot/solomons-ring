// Settings of the core service. The order: built-in defaults, then the settings file
// (`settings.json` in the data folder, or the file in SOLOMONS_RING_SETTINGS), then environment
// variables (the tests use them). No path of a particular PC belongs in this file: the paths of
// llama-server and of the model come from the settings file (see `core/settings.example.json`).

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { isPlamoTranslate, PLAMO_CONCURRENCY } from './backends/plamo-api.ts';
import { LANGUAGE_CODE } from './languages/index.ts';

export const CORE_DIR = fileURLToPath(new URL('..', import.meta.url));

/** The managed llama-server back end (PLaMo 3 Translate with its own prompt format). */
export interface LlamaServerSettings {
  type: 'llama-server';
  /** A fixed server. When set, the core never starts, stops or looks for a server. */
  url?: string;
  /** The program llama-server. Without it, the core can only use a server that already runs. */
  server?: string;
  /** The model file (GGUF). */
  model?: string;
  /** The model's name in the cache key. Default: the model file name without `.gguf`. */
  modelId: string;
  /** The port of the server that the core starts. */
  port: number;
  /** Ports where a PLaMo server that already runs is looked for (and used, never stopped). */
  scanPorts: number[];
  /** Free GPU memory that the start needs (MiB). */
  needFreeMiB: number;
  /**
   * Draft model for speculative decoding: the main model checks every guessed token, so the
   * translation stays the main model's translation. Measured on 2026-12-04 with PLaMo 31B and
   * the 0.8B draft: about 1.5 times as fast with 8 tokens ahead; the draft adds 556 MiB of GPU
   * memory. A missing file means no draft.
   */
  draftModel: string;
  draftMax: number;
  draftExtraMiB: number;
  /** The own server leaves the GPU after this idle time (the user's decision of 2026-12-02: 10 minutes). */
  idleMs: number;
  /** Tests only: the wait between two checks while a server loads (default 500 ms). Not read from the settings file. */
  pollMs?: number;
}

/** Any server with the OpenAI chat API: llama.cpp, LM Studio, Ollama, vLLM, MLX servers, or a cloud service. */
export interface OpenAICompatibleSettings {
  type: 'openai-compatible';
  /** The API's base URL with its version part, for example `http://127.0.0.1:11434/v1`. */
  baseUrl: string;
  /** The model name that the server expects. */
  model: string;
  /**
   * The environment variable that holds the API key, if the server needs one. The key itself is
   * never written into the settings file.
   */
  apiKeyEnv: string;
  /** Pieces that may run at the same time on this server. */
  maxConcurrency: number;
  /** The time limit of one request. */
  timeoutMs: number;
  /**
   * Fields added to every request, for example `{"reasoning_effort": "none"}` or
   * `{"chat_template_kwargs": {"enable_thinking": false}}` to switch off the thinking of a model.
   */
  extraBody: Record<string, unknown>;
}

export type BackendSettings = LlamaServerSettings | OpenAICompatibleSettings;

export interface Config {
  port: number;
  dataDir: string;
  /** The settings file that was read, or would be read. */
  settingsFile: string;
  /** Problems found in the settings file; the core logs them and shows them in /health. */
  settingsProblems: string[];
  /**
   * The target language code, for example 'ja' or 'de' (lower case). Its rules come from
   * `languages/` (`profileFor`); a language without its own profile uses the generic one.
   */
  language: string;
  /** The common glossary. Default: `core/languages/<language>/glossary.txt`. */
  commonGlossary: string;
  /**
   * The user's own glossary, for names of the user's own tools and projects (it wins over the
   * common one, a project glossary wins over it). Default: `glossary.<language>.txt` in the data
   * folder; a missing file is no problem.
   */
  userGlossary: string;
  /** The core itself ends after this idle time. */
  coreIdleMs: number;
  backend: BackendSettings;
  /** Pieces longer than this are split at sentence ends. The context of llama-server is 4096 tokens. */
  maxPieceChars: number;
  /**
   * 'required': every request except GET /health needs the token (step 2). 'transition': requests
   * without a token are still served, for relay processes that started before the token existed.
   */
  auth: 'required' | 'transition';
  /** The cache keeps at most this many translations; the ones used longest ago leave first. */
  cacheMaxEntries: number;
  /**
   * Servers outside this PC that the user approved (origins such as `https://api.example.com`).
   * The core sends text to a remote back end only when its origin is in this list (review after
   * step 4: consent is enforced by the core, not only by the panel). The panel adds the origin
   * when the user ticks the consent box; a user who edits the file by hand adds it there.
   */
  remoteAllowed: string[];
  /**
   * Project folders whose own glossary (`.solomons-ring/glossary*.txt`) the core may use. A
   * project glossary goes into the translator's prompt, so a repository from elsewhere could
   * steer the translation; it is used only below a folder of this list (review after step 4).
   */
  trustedProjects: string[];
  /**
   * True when a settings file (or the last valid copy) was read, or the environment names a
   * server. Without it the core runs, but `/health` says the translator is not set up, so the
   * relay leaves chats unchanged and the document tool refuses (review after step 4).
   */
  configured: boolean;
}

/** The origin of a URL (`https://host:port`), or '' when it is not a URL. */
export function originOf(url: string): string {
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Names that `backend.apiKeyEnv` may take: the key goes into this environment variable of the
 * core and is sent to the server, so it must not be a variable of the system or of Node
 * (`PATH`, `NODE_OPTIONS`). Allowed: `SOLOMONS_RING_*`, or a name that ends in `_API_KEY`,
 * `_KEY` or `_TOKEN`.
 */
export const API_KEY_ENV = /^(?:SOLOMONS_RING_[A-Z0-9_]+|[A-Z][A-Z0-9_]*_(?:API_KEY|KEY|TOKEN))$/;

/** A copy of the last settings file without problems, in the data folder (step 2). */
export const LAST_GOOD_SETTINGS = 'settings.last-good.json';

/** The core's access token, in the data folder; a new one at each start of the core (step 2). */
export const TOKEN_FILE = 'core.token';

type Env = Record<string, string | undefined>;

function llamaServerDefaults(dataDir: string): LlamaServerSettings {
  return {
    type: 'llama-server',
    modelId: '',
    port: 8095,
    scanPorts: [8091, 8092, 8093, 8094, 8095, 8080],
    needFreeMiB: 20300,
    draftModel: join(dataDir, 'models', 'plamo-3-translate-0.8b-Q4_K_M.gguf'),
    draftMax: 8,
    draftExtraMiB: 700,
    idleMs: 10 * 60_000,
  };
}

function openAICompatibleDefaults(): OpenAICompatibleSettings {
  return { type: 'openai-compatible', baseUrl: '', model: '', apiKeyEnv: 'SOLOMONS_RING_API_KEY', maxConcurrency: 1, timeoutMs: 120_000, extraBody: {} };
}

function defaults(dataDir: string): Config {
  return {
    port: 8790,
    dataDir,
    settingsFile: join(dataDir, 'settings.json'),
    settingsProblems: [],
    // The tested language. The plugin will write the user's choice into the settings file.
    language: 'ja',
    commonGlossary: '',
    userGlossary: '',
    coreIdleMs: 3 * 60 * 60_000,
    backend: llamaServerDefaults(dataDir),
    maxPieceChars: 1200,
    auth: 'required',
    cacheMaxEntries: 100_000,
    remoteAllowed: [],
    trustedProjects: [],
    configured: false,
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The kinds of values in the settings (step 1d: strict, because the plugin will write the file
 * from a form). A value of the wrong kind is ignored and listed in `settingsProblems`; the
 * default stays. An empty string means "not set" and is no problem.
 */
type Kind = 'path' | 'string' | 'url' | 'port' | 'count' | 'ms' | 'mib' | 'ports' | 'object' | 'origins' | 'paths';

const KIND_TEXT: Record<Kind, string> = {
  path: 'a path',
  string: 'a text',
  url: 'an http or https URL without a user name or password',
  port: 'a port number from 1 to 65535',
  count: 'a whole number from 1 to 100000',
  ms: 'a time in milliseconds, a whole number from 1 to 2592000000',
  mib: 'an amount in MiB, a whole number from 0 to 10000000',
  ports: 'a list of port numbers',
  object: 'an object',
  origins: 'a list of http or https origins such as "https://api.example.com"',
  paths: 'a list of absolute folder paths',
};

const isInt = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

function validUrl(v: string): boolean {
  try {
    const u = new URL(v);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password && !u.search && !u.hash;
  } catch {
    return false;
  }
}

function fits(kind: Kind, v: unknown): boolean {
  switch (kind) {
    case 'path':
    case 'string':
      return typeof v === 'string';
    case 'url':
      return typeof v === 'string' && validUrl(v);
    case 'port':
      return isInt(v, 1, 65535);
    case 'count':
      return isInt(v, 1, 100_000);
    case 'ms':
      return isInt(v, 1, 30 * 24 * 60 * 60_000);
    case 'mib':
      return isInt(v, 0, 10_000_000);
    case 'ports':
      return Array.isArray(v) && v.length > 0 && v.every((p) => isInt(p, 1, 65535));
    case 'object':
      return isObject(v);
    case 'origins':
      return Array.isArray(v) && v.every((o) => typeof o === 'string' && validUrl(o) && originOf(o) === o.toLowerCase().replace(/\/+$/, ''));
    case 'paths':
      return Array.isArray(v) && v.every((p) => typeof p === 'string' && isAbsolute(p));
  }
}

/** Copies the known keys of `src` into `dst` when their kind fits; reports the rest. */
function merge(dst: Record<string, unknown>, src: Record<string, unknown>, kinds: Record<string, Kind>, where: string, problems: string[], baseDir: string): void {
  for (const [k, v] of Object.entries(src)) {
    const kind = kinds[k];
    if (!kind) {
      problems.push(`${where}${k}: unknown setting, ignored`);
      continue;
    }
    if (v === '' || v === null) continue; // not set
    if (!fits(kind, v)) {
      problems.push(`${where}${k}: expected ${KIND_TEXT[kind]}, ignored`);
      continue;
    }
    // A relative path is relative to the folder of the settings file.
    dst[k] = kind === 'path' && !isAbsolute(v as string) ? resolve(baseDir, v as string) : v;
  }
}

/** A value from an environment variable, checked like the same setting in the file. */
function envNumber(env: Env, name: string, kind: Kind, problems: string[]): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const v = Number(raw);
  if (!fits(kind, v)) {
    problems.push(`${name}: expected ${KIND_TEXT[kind]}, ignored`);
    return undefined;
  }
  return v;
}

const TOP_KEYS: Record<string, Kind> = {
  port: 'port',
  language: 'string',
  glossary: 'path',
  coreIdleMs: 'ms',
  maxPieceChars: 'count',
  auth: 'string',
  cacheMaxEntries: 'count',
  remoteAllowed: 'origins',
  trustedProjects: 'paths',
};
const LLAMA_KEYS: Record<string, Kind> = {
  type: 'string',
  url: 'url',
  server: 'path',
  model: 'path',
  modelId: 'string',
  port: 'port',
  scanPorts: 'ports',
  needFreeMiB: 'mib',
  draftModel: 'path',
  draftMax: 'count',
  draftExtraMiB: 'mib',
  idleMs: 'ms',
};
const OPENAI_KEYS: Record<string, Kind> = {
  type: 'string',
  baseUrl: 'url',
  model: 'string',
  apiKeyEnv: 'string',
  maxConcurrency: 'count',
  timeoutMs: 'ms',
  extraBody: 'object',
};
/** Request fields that only the core sets (see `requestBody` in the openai-compatible back end). */
const RESERVED_EXTRA = ['model', 'messages', 'stream'];

/**
 * The data folder: `%LOCALAPPDATA%\solomons-ring` on Windows, `~/.local/share/solomons-ring` elsewhere
 * (the relay has the same rule in `relay/src/sys_unix.rs`). Not `~/Library/Application Support`: the
 * relay's path goes into Orca's Command setting, where a space needs quotes.
 */
export function dataDirOf(env: Env, platform: NodeJS.Platform = process.platform): string {
  if (env.SOLOMONS_RING_DATA) return env.SOLOMONS_RING_DATA;
  if (platform === 'win32') return join(env.LOCALAPPDATA ?? join(env.USERPROFILE ?? '.', 'AppData', 'Local'), 'solomons-ring');
  return join(env.HOME || homedir(), '.local', 'share', 'solomons-ring');
}

/**
 * `text`: check this content as if it were the settings file (the panel checks a new file before
 * it writes it; no temporary file, no fallback to the last valid copy).
 */
export function loadConfig(env: Env, text?: string): Config {
  const dataDir = dataDirOf(env);
  const cfg = defaults(dataDir);
  const problems = cfg.settingsProblems;
  if (env.SOLOMONS_RING_SETTINGS) cfg.settingsFile = resolve(env.SOLOMONS_RING_SETTINGS);

  if (text !== undefined || existsSync(cfg.settingsFile)) {
    let raw: unknown;
    try {
      raw = JSON.parse((text ?? readFileSync(cfg.settingsFile, 'utf8')).replace(/^﻿/, ''));
    } catch (e) {
      // The problems go into the diagnostics: never a value of the file, which may be a misplaced key
      // (the message of JSON.parse quotes the text).
      problems.push(`cannot read ${cfg.settingsFile}: ${e instanceof SyntaxError ? 'it is not valid JSON' : (e as Error).message}`);
    }
    if (raw !== undefined && !isObject(raw)) {
      problems.push(`${cfg.settingsFile}: expected a JSON object`);
      raw = undefined;
    }
    // A broken file: the last file without problems is used instead (written by the core).
    const lastGood = join(dataDir, LAST_GOOD_SETTINGS);
    if (raw === undefined && text === undefined && existsSync(lastGood)) {
      try {
        raw = JSON.parse(readFileSync(lastGood, 'utf8').replace(/^\uFEFF/, ''));
        problems.push(`using the last valid settings (${LAST_GOOD_SETTINGS}) until the settings file is fixed`);
      } catch {
        raw = undefined;
      }
    }
    if (isObject(raw)) {
      cfg.configured = true;
      const baseDir = dirname(cfg.settingsFile);
      const { backend, ...top } = raw;
      const t: Record<string, unknown> = {};
      merge(t, top, TOP_KEYS, '', problems, baseDir);
      if (Array.isArray(t.remoteAllowed)) cfg.remoteAllowed = (t.remoteAllowed as string[]).map(originOf);
      if (Array.isArray(t.trustedProjects)) cfg.trustedProjects = (t.trustedProjects as string[]).map((p) => resolve(p));
      if (typeof t.port === 'number') cfg.port = t.port;
      if (typeof t.coreIdleMs === 'number') cfg.coreIdleMs = t.coreIdleMs;
      if (typeof t.maxPieceChars === 'number') cfg.maxPieceChars = t.maxPieceChars;
      if (typeof t.cacheMaxEntries === 'number') cfg.cacheMaxEntries = t.cacheMaxEntries;
      if (t.auth === 'required' || t.auth === 'transition') cfg.auth = t.auth;
      else if (t.auth !== undefined) problems.push(`auth: expected "required" or "transition", ignored`);
      if (typeof t.glossary === 'string') cfg.commonGlossary = t.glossary;
      if (typeof t.language === 'string') {
        if (LANGUAGE_CODE.test(t.language)) cfg.language = t.language.toLowerCase();
        else problems.push(`language: not a language code such as "ja" or "pt-br", ignored`);
      }
      if (backend !== undefined && backend !== null) {
        if (!isObject(backend)) problems.push('backend: expected an object, ignored');
        else if (backend.type === undefined || backend.type === '' || backend.type === 'llama-server') {
          merge(cfg.backend as unknown as Record<string, unknown>, backend, LLAMA_KEYS, 'backend.', problems, baseDir);
        } else if (backend.type === 'openai-compatible') {
          const o = openAICompatibleDefaults();
          merge(o as unknown as Record<string, unknown>, backend, OPENAI_KEYS, 'backend.', problems, baseDir);
          o.baseUrl = o.baseUrl.replace(/\/+$/, '');
          if (isPlamoTranslate(o.model) && backend.maxConcurrency === undefined) o.maxConcurrency = PLAMO_CONCURRENCY;
          if (!API_KEY_ENV.test(o.apiKeyEnv)) {
            problems.push(`backend.apiKeyEnv: this name is not allowed (SOLOMONS_RING_..., or a name that ends in _API_KEY, _KEY or _TOKEN), ignored`);
            o.apiKeyEnv = openAICompatibleDefaults().apiKeyEnv;
          }
          for (const k of Object.keys(o.extraBody)) {
            if (RESERVED_EXTRA.includes(k)) problems.push(`backend.extraBody.${k}: set by the core, ignored`);
          }
          if (!o.baseUrl) problems.push('backend.baseUrl: required for openai-compatible');
          if (!o.model) problems.push('backend.model: required for openai-compatible');
          cfg.backend = o;
        } else problems.push('backend.type: not supported, ignored');
      }
    }
  }

  cfg.port = envNumber(env, 'SOLOMONS_RING_PORT', 'port', problems) ?? cfg.port;
  cfg.coreIdleMs = envNumber(env, 'SOLOMONS_RING_CORE_IDLE_MS', 'ms', problems) ?? cfg.coreIdleMs;
  const envLanguage = env.SOLOMONS_RING_LANGUAGE?.trim();
  if (envLanguage) {
    if (LANGUAGE_CODE.test(envLanguage)) cfg.language = envLanguage.toLowerCase();
    else problems.push('SOLOMONS_RING_LANGUAGE: not a language code, ignored');
  }
  cfg.commonGlossary = env.SOLOMONS_RING_GLOSSARY ?? (cfg.commonGlossary || join(CORE_DIR, 'languages', cfg.language, 'glossary.txt'));
  cfg.userGlossary = env.SOLOMONS_RING_USER_GLOSSARY ?? join(dataDir, `glossary.${cfg.language}.txt`);
  const b = cfg.backend;
  if (b.type === 'llama-server') {
    const url = env.SOLOMONS_RING_PLAMO_URL?.trim();
    if (url) {
      if (validUrl(url)) {
        b.url = url;
        cfg.configured = true;
      } else problems.push(`SOLOMONS_RING_PLAMO_URL: expected ${KIND_TEXT.url}, ignored`);
    }
    b.draftModel = env.SOLOMONS_RING_DRAFT ?? b.draftModel;
    b.idleMs = envNumber(env, 'SOLOMONS_RING_PLAMO_IDLE_MS', 'ms', problems) ?? b.idleMs;
    if (!b.modelId) b.modelId = b.model ? b.model.replace(/^.*[\\/]/, '').replace(/\.gguf$/i, '') : 'plamo-3-translate';
  }
  return cfg;
}

export const config = loadConfig(process.env);
