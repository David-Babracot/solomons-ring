// A client of the core service for the document tool: it starts the core when it does not
// answer, like the relay does, and sends one chunk at a time as background work.
//
// The target language is the running core's language, not the one of this process's settings
// (they differ after a settings change until the core restarts; review of 2026-12-06). A run
// takes the language once and stops if the core's language changes during the run.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, TOKEN_FILE } from './config.ts';
import type { ChunkTranslator } from './doc.ts';

const BASE = `http://127.0.0.1:${config.port}`;

/** The token of the running core (step 2), read at each request: the core makes a new one at each start. */
function authHeaders(): Record<string, string> {
  try {
    return { Authorization: `Bearer ${readFileSync(join(config.dataDir, TOKEN_FILE), 'utf8').trim()}` };
  } catch {
    return {};
  }
}

async function health(): Promise<any | undefined> {
  try {
    const r = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return undefined;
    const d: any = await r.json();
    return d?.name === 'solomons-ring-core' ? d : undefined;
  } catch {
    return undefined;
  }
}

export async function ensureCore(): Promise<void> {
  if (await health()) return;
  const server = fileURLToPath(new URL('./server.ts', import.meta.url));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', server, '--detach'], {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    cwd: config.dataDir,
  });
  child.unref();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await health()) return;
  }
  throw new Error('the core service does not answer');
}

/** The target language of the running core. */
export async function coreLanguage(): Promise<string> {
  const h = await health();
  if (!h) throw new Error('the core service does not answer');
  if (typeof h.language !== 'string') throw new Error(`the running core ${h.version ?? ''} does not name its language; restart it`);
  return h.language;
}

/** Translates chunks with the running core, as long as its language stays `language`. */
export function coreTranslator(language: string): ChunkTranslator {
  return async (text, cwd, before, signal) => {
    const r = await fetch(`${BASE}/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ text, cwd, before, session: 'document', kind: 'document', background: true, deadline_ms: 600_000 }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(620_000)]) : AbortSignal.timeout(620_000),
    });
    if (!r.ok) throw new Error(`the core answered ${r.status}`);
    const d: any = await r.json();
    if (d.language !== language) throw new Error(`the core's language changed from ${language} to ${d.language ?? 'unknown'} during the run; run the tool again`);
    return { text: String(d.text ?? text), status: String(d.status ?? 'unavailable') };
  };
}
