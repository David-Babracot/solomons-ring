// Picks the back end that the settings name, behind the consent gate (review after step 4): text
// goes to a server outside this PC only when the user approved its origin (`remoteAllowed`).

import { originOf, type Config } from '../config.ts';
import type { Backend, PieceRequest, Translation } from './backend.ts';
import { LlamaServerBackend } from './llama-server.ts';
import { OpenAICompatibleBackend } from './openai-compatible.ts';

/** Why the translator cannot be used now, or null. The relay and the document tool ask for it. */
export type NotReady = 'unconfigured' | 'incomplete' | 'not-approved' | 'insecure-key';

/** The server that the settings send text to (empty for a managed llama-server on this PC). */
export function backendUrl(cfg: Config): string {
  const b = cfg.backend;
  return b.type === 'openai-compatible' ? b.baseUrl : (b.url ?? '');
}

/**
 * Whether the settings allow the translator to work, without asking the server. Static on
 * purpose: a server that failed once must not stop the relay from trying again later.
 */
export function readiness(cfg: Config, backend: Pick<Backend, 'remote'>, apiKeySet: boolean): NotReady | null {
  if (!cfg.configured) return 'unconfigured';
  const b = cfg.backend;
  if (b.type === 'openai-compatible' ? !b.baseUrl || !b.model : !b.url && (!b.server || !b.model)) return 'incomplete';
  if (backend.remote) {
    const origin = originOf(backendUrl(cfg));
    if (!cfg.remoteAllowed.includes(origin)) return 'not-approved';
    // An API key travels in clear text over http.
    if (apiKeySet && origin.startsWith('http:')) return 'insecure-key';
  }
  return null;
}

const REASON: Record<NotReady, string> = {
  unconfigured: 'the translator is not set up yet (no settings file); open the setup panel of Solomon\'s Ring',
  incomplete: 'the translator settings are incomplete',
  'not-approved': 'the server is outside this PC and its address is not approved (remoteAllowed); approve it in the setup panel',
  'insecure-key': 'an API key is sent to a server outside this PC only over https',
};

export function notReadyText(r: NotReady): string {
  return REASON[r];
}

/** Refuses to send text when the server is outside this PC and not approved. */
class Gate implements Backend {
  readonly cacheId: string;
  readonly maxConcurrency: number;
  readonly remote: boolean;
  readonly backgroundPerMinute: number | undefined;
  private inner: Backend;
  private block: NotReady | null;

  constructor(inner: Backend, block: NotReady | null) {
    this.inner = inner;
    this.block = block;
    this.cacheId = inner.cacheId;
    this.maxConcurrency = inner.maxConcurrency;
    this.remote = inner.remote;
    this.backgroundPerMinute = inner.backgroundPerMinute;
  }

  get onRateLimit(): (() => void) | undefined {
    return this.inner.onRateLimit;
  }
  set onRateLimit(f: (() => void) | undefined) {
    this.inner.onRateLimit = f;
  }

  translate(req: PieceRequest): Promise<Translation> {
    if (this.block) return Promise.reject(new Error(REASON[this.block]));
    return this.inner.translate(req);
  }
  attempts(...a: Parameters<Backend['attempts']>) {
    return this.inner.attempts(...a);
  }
  warm(): void {
    if (!this.block) this.inner.warm();
  }
  async adopt(): Promise<void> {
    await this.inner.adopt?.();
  }
  status() {
    const s = this.inner.status();
    return this.block ? { ...s, state: 'blocked', last_error: REASON[this.block] } : s;
  }
  stop() {
    return this.inner.stop();
  }
  stopSync() {
    this.inner.stopSync();
  }
}

export function createBackend(cfg: Config, env: Record<string, string | undefined>, log: (msg: string) => void): Backend {
  const b = cfg.backend;
  const inner = b.type === 'openai-compatible' ? new OpenAICompatibleBackend(b, env, log) : new LlamaServerBackend(b, cfg.dataDir, log);
  const apiKeySet = b.type === 'openai-compatible' && Boolean(env[b.apiKeyEnv]);
  const r = readiness(cfg, inner, apiKeySet);
  // Only the gates of sending: a missing setting is reported by the back end itself.
  const block = r === 'not-approved' || r === 'insecure-key' ? r : null;
  if (block) log(`back end blocked: ${REASON[block]}`);
  return new Gate(inner, block);
}
