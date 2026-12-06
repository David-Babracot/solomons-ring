// The settings form of the setup panel (PLAN-plugin.md section 19, decision 2). The panel shows a
// few settings of the core's `settings.json`; saving changes only those keys and keeps every other
// key of the file (a power user's own settings). A new file is checked with the core's own loader
// before it replaces the old one, so the panel never writes settings that the core would ignore.
//
// Since the review after step 4: the check runs in memory (no temporary file beside the settings);
// a settings file that cannot be read is never overwritten; consent for a server outside this PC
// is stored as its origin in `remoteAllowed`, which the core enforces; without a settings file the
// form starts with a server with the OpenAI API and Orca's UI language.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isLoopback } from '../core/src/backends/backend.ts';
import { loadConfig, originOf, type Config } from '../core/src/config.ts';
import type { BackendType, SettingsForm } from './protocol.ts';

export type { SettingsForm };

type Raw = Record<string, unknown>;
const isObject = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** The settings file as JSON; an unreadable file counts as empty (the core then uses its fallback). */
export function readRaw(file: string): Raw {
  const r = readSettings(file);
  return 'raw' in r ? r.raw : {};
}

/** The settings file as JSON: empty when it does not exist; `unreadable` when it is not a JSON object. */
export function readSettings(file: string): { raw: Raw } | { unreadable: string } {
  if (!existsSync(file)) return { raw: {} };
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
    return isObject(raw) ? { raw } : { unreadable: 'not a JSON object' };
  } catch (e) {
    return { unreadable: (e as Error).message };
  }
}

/**
 * The form for the panel: what the file says, else what the core uses. Without a settings file
 * (a new user): a server with the OpenAI API and `language`, Orca's UI language.
 */
export function formOf(raw: Raw, cfg: Config, language?: string): SettingsForm {
  const b = isObject(raw.backend) ? raw.backend : {};
  const fresh = !cfg.configured && Object.keys(raw).length === 0;
  const type: BackendType = b.type === 'openai-compatible' || (fresh && b.type === undefined) ? 'openai-compatible' : 'llama-server';
  return {
    language: str(raw.language) || (fresh && language ? language : cfg.language),
    type,
    baseUrl: type === 'openai-compatible' ? str(b.baseUrl) : '',
    model: type === 'openai-compatible' ? str(b.model) : '',
    extraBody: type === 'openai-compatible' && isObject(b.extraBody) ? JSON.stringify(b.extraBody) : '',
    server: type === 'llama-server' ? str(b.server) : '',
    modelFile: type === 'llama-server' ? str(b.model) : '',
    draftModel: type === 'llama-server' ? str(b.draftModel) : '',
    url: type === 'llama-server' ? str(b.url) : '',
  };
}

/** The server of the form (empty for a managed llama-server). */
export function formUrl(form: SettingsForm): string {
  return (form.type === 'openai-compatible' ? form.baseUrl : form.url).trim();
}

/** The origin that reply text goes to, when it leaves this PC; null for a server on this PC. */
export function remoteOrigin(form: SettingsForm): string | null {
  const url = formUrl(form);
  if (!url) return null;
  try {
    return isLoopback(url) ? null : originOf(url) || null;
  } catch {
    return null;
  }
}

/** The origins that the user approved, from the settings file. */
export function approvedOrigins(raw: Raw): string[] {
  return Array.isArray(raw.remoteAllowed) ? raw.remoteAllowed.filter((o): o is string => typeof o === 'string').map((o) => originOf(o)).filter(Boolean) : [];
}

/**
 * The new file content: the form's keys changed, every other key kept. `approve`: an origin
 * outside this PC that the user agreed to (added to `remoteAllowed`). A change of the translator
 * type drops the settings of the other type (the core would refuse them as unknown keys).
 */
export function applyForm(raw: Raw, form: SettingsForm, approve?: string): { raw: Raw } | { error: 'badJson' } {
  const next: Raw = { ...raw };
  const lang = form.language.trim();
  if (lang) next.language = lang;
  else delete next.language;
  if (approve) {
    const list = approvedOrigins(raw);
    if (!list.includes(approve)) next.remoteAllowed = [...list, approve];
  }
  const prev = isObject(raw.backend) ? raw.backend : {};
  const set = (o: Raw, key: string, value: string) => {
    if (value.trim()) o[key] = value.trim();
    else delete o[key];
  };
  if (form.type === 'openai-compatible') {
    const b: Raw = prev.type === 'openai-compatible' ? { ...prev } : {};
    b.type = 'openai-compatible';
    set(b, 'baseUrl', form.baseUrl);
    set(b, 'model', form.model);
    const extra = form.extraBody.trim();
    if (!extra) delete b.extraBody;
    else {
      try {
        const parsed = JSON.parse(extra);
        if (!isObject(parsed)) return { error: 'badJson' };
        b.extraBody = parsed;
      } catch {
        return { error: 'badJson' };
      }
    }
    next.backend = b;
  } else {
    const b: Raw = prev.type === undefined || prev.type === 'llama-server' ? { ...prev } : {};
    b.type = 'llama-server';
    set(b, 'server', form.server);
    set(b, 'model', form.modelFile);
    set(b, 'draftModel', form.draftModel);
    set(b, 'url', form.url);
    next.backend = b;
  }
  return { raw: next };
}

/** The problems that the core would find in this content, plus missing files of llama-server. */
export function validate(raw: Raw, settingsFile: string, dataDir: string): string[] {
  // Checked in memory as if it were the settings file, so relative paths resolve the same way.
  const cfg = loadConfig({ SOLOMONS_RING_DATA: dataDir, SOLOMONS_RING_SETTINGS: settingsFile }, JSON.stringify(raw));
  const problems = [...cfg.settingsProblems];
  const b = cfg.backend;
  // Without paths, llama-server can still use a server that already runs on its scan ports.
  if (b.type === 'llama-server' && !b.url) {
    if (b.server && !existsSync(b.server)) problems.push(`backend.server: ${b.server} does not exist`);
    if (b.model && !existsSync(b.model)) problems.push(`backend.model: ${b.model} does not exist`);
  }
  return problems;
}

/** Replaces the settings file atomically (a temporary file of this process, then a rename). */
export function writeSettings(settingsFile: string, raw: Raw): void {
  mkdirSync(dirname(settingsFile), { recursive: true });
  const tmp = `${settingsFile}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    renameSync(tmp, settingsFile);
  } finally {
    rmSync(tmp, { force: true });
  }
}
