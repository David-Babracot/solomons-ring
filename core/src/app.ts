// The core service as a module: the HTTP API on 127.0.0.1, its access checks and its lifetime.
// `server.ts` starts it as a process; the tests start it inside the test.
//
//   GET  /health     open: name, version, language, translate_ready (clients use it to find a
//                    usable core); with the token also the back end, the settings, the queue
//                    and the relay's reports
//   POST /translate  {text, cwd?, session?, deadline_ms?, kind?, background?}  ->  {text, status,
//                    ...counts, language, mark, fold_label}
//   POST /translate/items  {items: string[], session?, cwd?, deadline_ms?, store?}  ->  {items:
//                    [{text, translated}], status, language}: short separate strings (question
//                    cards); `store: false` (core 0.18.0) reads and writes no cache and no
//                    statistics, and is refused with a translator outside this PC
//   POST /events     {counts: {kind: n}}: counts that the plugin reports about translation checks
//                    (core 0.18.1); `/health` with the token shows all counts as `events`
//   GET  /recent     the recent chat translations, without their texts (core 0.18.0)
//   GET  /recent/<id>  one of them with its pieces, for the translation check of the panel
//   POST /mcp        MCP over HTTP (JSON-RPC, plain JSON answers): the document tool
//                    `translate_document` for agents in Orca (the plugin manifest declares it)
//   POST /prefetch   {text, cwd?, session?}: queue the finished part of a reply, return at once
//   POST /warm       starts the back end's server early
//   POST /focus      {session}: this session goes first in the queue
//   GET  /stats?since=<epoch ms>  totals without text
//   POST /cache/clear  removes all stored translations and failed checks (they hold reply text)
//   POST /shutdown   {keep_model?}: ends this core, for example to replace it with a newer one;
//                    the loaded model stays for the next core unless keep_model is false
//   POST /owner      {pid}: the plugin worker that adopts this core; while it lives, the core
//                    does not end when idle
//   POST /relay/report  {event: chat|problem|clear, version, claude?, kind?}: the relay reports
//                    the start of a chat and a problem with the stream (step 4); `/health` shows
//                    the result as `relay` (`relay-state.ts`)
//
// Access (step 2): every request must name this core in `Host` (127.0.0.1:<port> or
// localhost:<port>) and must not come from a web page (no `Origin` header). Every request except
// GET /health needs `Authorization: Bearer <token>`. The core makes a new random token at each
// start and writes it to `core.token` in the data folder, which only the user can read; the
// relay, the document tool and the worker read it there. With the setting `auth: "transition"`,
// requests without a token are still served (for relay processes that started before the token
// existed); a wrong token is always refused.
//
// `/recent` returns reply text, and only the plugin sends `/events`, so both need the token always,
// also with `auth: "transition"`. A `/translate` request without a token is served there, but it is
// not kept in the recent records.
//
// `/mcp` is the exception to the token (step 3): Orca passes a manifest `url` server to the agents
// without headers, and the token changes at each start. The Host and Origin checks still apply,
// and the endpoint only makes or refreshes `name.<code>.md` beside an existing `.md` file named by
// an absolute path; its answers hold counts, never document text (`mcp-protocol.ts`).

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Backend } from './backends/backend.ts';
import { createBackend, notReadyText, readiness } from './backends/index.ts';
import { Store, type Purpose } from './cache.ts';
import { TOKEN_FILE, type Config } from './config.ts';
import { translateItems, MAX_ITEMS } from './items.ts';
import { profileFor } from './languages/index.ts';
import { handleRpc, WAIT_MS, type ToolContext } from './mcp-protocol.ts';
import { RecentStore } from './recent.ts';
import { RelayStateStore } from './relay-state.ts';
import { ShadowRunner, type ShadowDeps } from './shadow.ts';
import { Engine } from './translate.ts';
import { VERSION } from './version.ts';

export { VERSION };

/** Request bodies larger than this are refused (a chat reply is far smaller). */
const MAX_BODY = 4 * 1024 * 1024;
/** Sessions of the panel itself: their item translations are not question cards. */
const INTERNAL_SESSIONS = new Set(['setup-panel', 'translation-check']);
/**
 * Counts that the plugin may report (`POST /events`): finished, clean and failed checks, and where
 * the findings sit (a piece that ends with a question, the last checked piece, elsewhere).
 */
const PLUGIN_EVENTS = new Set(['check_done', 'check_clean', 'check_failed', 'finding_question', 'finding_last', 'finding_other']);
/** The session of the document tool's requests (`client.ts`); other documents come from other programs. */
const DOCUMENT_SESSION = 'document';
/** What the plugin may report with `POST /tokens` (core 0.20.0): a translation check by Claude Code. */
const CLAUDE_ENGINE = /^claude-code\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_TOKENS_REPORTED = 100_000_000;
/** Requests that need the token also with `auth: "transition"`: no old relay sends them. */
const tokenAlways = (path: string) => path === '/recent' || path.startsWith('/recent/') || path === '/events' || path === '/tokens';
/** A question card of a chat, the explanations of a check, or texts of the panel and of other programs. */
const itemsPurpose = (session: unknown): Purpose =>
  typeof session !== 'string' || session === '' ? 'other' : session === 'translation-check' ? 'check' : INTERNAL_SESSIONS.has(session) ? 'other' : 'question';
/** JSON-RPC messages in one `/mcp` request (clients send one; a batch runs in order). */
const MAX_MCP_BATCH = 10;

export interface CoreOptions {
  log: (msg: string) => void;
  /** A back end for tests; default: the one that the settings name. */
  backend?: Backend;
  /** The worker's process: while it lives, the core does not end when idle. */
  ownerPid?: number;
  /** Called when the core ends (default: nothing; `server.ts` exits the process). */
  onExit?: (code: number) => void;
  env?: Record<string, string | undefined>;
  /** The settings file of the parallel test of a second model (`shadow.ts`); none: no test. */
  shadowFile?: string;
  /** For tests of the parallel test. */
  shadowDeps?: Partial<ShadowDeps>;
}

export interface Core {
  server: Server;
  port: number;
  token: string;
  store: Store;
  engine: Engine;
  /** Ends the core. keepModel: leave a model server that this core started running. */
  close(reason: string, keepModel?: boolean): void;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

class HttpError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function send(res: ServerResponse, code: number, body: unknown): void {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length });
  res.end(data);
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'the request is too large');
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'the request is not JSON');
  }
}

function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function startCore(cfg: Config, opts: CoreOptions): Promise<Core> {
  const { log } = opts;
  mkdirSync(cfg.dataDir, { recursive: true });
  for (const p of cfg.settingsProblems) log(`settings: ${p}`);
  const store = new Store(cfg.dataDir);
  const env = opts.env ?? process.env;
  const backend = opts.backend ?? createBackend(cfg, env, log);
  log(`back end ${backend.cacheId}, max concurrency ${backend.maxConcurrency}, remote ${backend.remote}`);
  // Whether the settings let the translator work (static; see `readiness`). The relay starts a
  // chat with translation only when it is null; the document tool refuses otherwise.
  const notReady = readiness(cfg, backend, cfg.backend.type === 'openai-compatible' && Boolean(env[cfg.backend.apiKeyEnv]));
  if (notReady) log(`translator not ready: ${notReadyText(notReady)}`);
  const engine = new Engine(cfg, store, backend, log);
  backend.onRateLimit = () => {
    try {
      store.countEvent('rate_limit');
    } catch (e) {
      log(`event not stored: ${(e as Error).message}`);
    }
  };
  const recent = new RecentStore();
  engine.recent = recent;
  const lang = profileFor(cfg.language);
  const relay = new RelayStateStore(cfg.dataDir);
  const shadow = opts.shadowFile
    ? new ShadowRunner({
        store,
        lang,
        language: cfg.language,
        dataDir: cfg.dataDir,
        file: opts.shadowFile,
        reservedPorts: cfg.backend.type === 'llama-server' ? [...cfg.backend.scanPorts, cfg.backend.port, cfg.port] : [cfg.port],
        log,
        ...opts.shadowDeps,
      })
    : undefined;
  if (shadow) engine.onStored = (key, context) => shadow.added(key, context);
  const token = randomBytes(32).toString('hex');
  const tokenFile = join(cfg.dataDir, TOKEN_FILE);
  const startedAt = Date.now();
  let lastRequest = Date.now();
  let port = cfg.port;
  let tokenless = 0;
  let closed = false;
  let ownerPid = opts.ownerPid;

  // The document tool inside the core: chunks go to the engine directly, as background work.
  const mcpContext: ToolContext = {
    entrance: 'http',
    prepare: async () => {
      if (notReady) throw new Error(notReadyText(notReady));
    },
    language: async () => lang,
    translator: () => async (text, cwd, before) => {
      const r = await engine.translate({ text, cwd, before, session: DOCUMENT_SESSION, kind: 'document', purpose: 'document', background: true, deadlineMs: 600_000 });
      return { text: r.text, status: r.status };
    },
  };

  // MCP over HTTP: POST only, plain JSON answers, no sessions, no event stream.
  const handleMcp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST', 'Content-Length': 0 });
      res.end();
      return;
    }
    const body = await readJson(req);
    const messages = Array.isArray(body) ? body : [body];
    if (messages.length > MAX_MCP_BATCH) throw new HttpError(400, `at most ${MAX_MCP_BATCH} messages in one request`);
    // One after the other: a batch must not start many document runs at once.
    const answers: object[] = [];
    // All messages of one request share one wait, so that the client gets an answer in time.
    const until = Date.now() + WAIT_MS;
    for (const m of messages) {
      if (m?.method === 'tools/call') log(`mcp tools/call ${JSON.stringify(String(m.params?.name ?? '').slice(0, 64))}`);
      const a = await handleRpc(m, lang, { ...mcpContext, waitMs: Math.max(0, until - Date.now()) });
      if (a !== undefined) answers.push(a);
    }
    if (answers.length === 0) {
      // Only notifications.
      res.writeHead(202, { 'Content-Length': 0 });
      res.end();
      return;
    }
    return send(res, 200, Array.isArray(body) ? answers : answers[0]);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    if (req.method === 'GET' && url.pathname === '/health') {
      // Open to every client on this PC: only what a client needs to find a usable core. The
      // details (paths, the translator's server and errors, the relay's reports) need the token
      // (review after step 4); a wrong or missing token gets the open part.
      const open = {
        ok: true,
        name: 'solomons-ring-core',
        version: VERSION,
        pid: process.pid,
        auth: cfg.auth,
        language: cfg.language,
        language_name: lang.name,
        language_profile: lang.tested ? lang.code : 'generic',
        translate_ready: notReady === null,
        not_ready: notReady,
      };
      const given = req.headers.authorization;
      if (given === undefined || !sameToken(given, `Bearer ${token}`)) return send(res, 200, open);
      return send(res, 200, {
        ...open,
        owner_pid: ownerPid ?? null,
        uptime_s: Math.round((Date.now() - startedAt) / 1000),
        tokenless_requests: tokenless,
        backend: backend.status(),
        settings: { file: cfg.settingsFile, problems: cfg.settingsProblems, configured: cfg.configured },
        queue: engine.queueLength,
        tokens: store.usageSummary(),
        token_use: store.tokenSummary(),
        recent_records: recent.size,
        events: store.eventSummary(),
        ...(shadow ? { shadow: shadow.status() } : {}),
        relay: relay.state,
      });
    }
    // Everything else needs the token, except /mcp (see the top of this file).
    const auth = req.headers.authorization;
    if (url.pathname === '/mcp') {
      if (auth !== undefined && !sameToken(auth, `Bearer ${token}`)) throw new HttpError(401, 'the token is wrong');
      return handleMcp(req, res);
    }
    if (auth === undefined) {
      if (cfg.auth !== 'transition' || tokenAlways(url.pathname)) throw new HttpError(401, 'a token is required');
      if (tokenless++ === 0) log('a request without a token was served (auth: transition)');
    } else if (!sameToken(auth, `Bearer ${token}`)) {
      throw new HttpError(401, 'the token is wrong');
    }
    if (req.method === 'POST' && url.pathname === '/translate') {
      const body = await readJson(req);
      if (typeof body.text !== 'string') return send(res, 400, { error: 'text is required' });
      const session = typeof body.session === 'string' ? body.session : '';
      const purpose: Purpose = body.kind === 'document' ? (session === DOCUMENT_SESSION ? 'document' : 'other') : session !== '' ? 'chat' : 'other';
      const r = await engine.translate({
        text: body.text,
        before: body.kind === 'document' && typeof body.before === 'string' ? body.before : undefined,
        purpose,
        cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
        session: typeof body.session === 'string' ? body.session : undefined,
        deadlineMs: Number.isFinite(body.deadline_ms) ? Math.max(0, Math.min(600_000, body.deadline_ms)) : undefined,
        kind: body.kind === 'document' ? 'document' : 'chat',
        background: body.background === true,
        // Chat replies of the relay: a session id, not a document (Argus sends `kind: document`),
        // and the token (a client without one must not put text into the list of the check).
        record: auth !== undefined && body.kind !== 'document' && typeof body.session === 'string' && body.session !== '',
      });
      log(`translate status=${r.status} blocks=${r.blocks} new=${r.translated} cached=${r.cached} failed=${r.failed} late=${r.late} skipped=${r.skipped} chars=${body.text.length} ms=${r.ms}`);
      return send(res, 200, { ...r, language: cfg.language, mark: lang.untranslatedMark, fold_label: lang.foldLabel });
    }
    if (req.method === 'POST' && url.pathname === '/translate/items') {
      const body = await readJson(req);
      const items = body.items;
      if (!Array.isArray(items) || !items.every((s) => typeof s === 'string')) return send(res, 400, { error: 'items must be a list of strings' });
      if (items.length > MAX_ITEMS) return send(res, 400, { error: `at most ${MAX_ITEMS} items` });
      // Text that must not be stored must not leave this PC either.
      if (body.store === false && backend.remote) return send(res, 400, { error: 'store-false-remote' });
      const r = await translateItems(engine, lang, items, {
        session: typeof body.session === 'string' ? body.session : undefined,
        cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
        deadlineMs: Number.isFinite(body.deadline_ms) ? Math.max(0, Math.min(600_000, body.deadline_ms)) : undefined,
        store: body.store !== false,
        purpose: itemsPurpose(body.session),
      });
      log(`items status=${r.status} items=${items.length} translated=${r.items.filter((i) => i.translated).length} ms=${r.ms}`);
      // A question card of a chat (the relay sends the chat's session); not the panel's own texts.
      if (body.store !== false && typeof body.session === 'string' && body.session !== '' && !INTERNAL_SESSIONS.has(body.session)) store.countEvent('card');
      return send(res, 200, { ...r, language: cfg.language });
    }
    if (req.method === 'POST' && url.pathname === '/prefetch') {
      const body = await readJson(req);
      if (typeof body.text !== 'string') return send(res, 400, { error: 'text is required' });
      const r = engine.prefetch({
        text: body.text,
        purpose: typeof body.session === 'string' && body.session !== '' ? 'chat' : 'other',
        cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
        session: typeof body.session === 'string' ? body.session : undefined,
      });
      if (r.queued > 0) log(`prefetch queued=${r.queued} known=${r.known} chars=${body.text.length}`);
      return send(res, 200, r);
    }
    if (req.method === 'POST' && url.pathname === '/warm') {
      backend.warm();
      return send(res, 200, { ok: true, backend: backend.status() });
    }
    if (req.method === 'POST' && url.pathname === '/focus') {
      const body = await readJson(req);
      engine.focus = typeof body.session === 'string' ? body.session : undefined;
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/stats') {
      const since = Number(url.searchParams.get('since') ?? 0);
      return send(res, 200, store.summary(Number.isFinite(since) ? since : 0));
    }
    if (req.method === 'POST' && url.pathname === '/events') {
      // Counts that the plugin reports about translation checks (core 0.18.1); numbers only.
      const body = await readJson(req);
      // Fixed codes only: the answer never repeats what the request said.
      const counts = body?.counts;
      if (typeof counts !== 'object' || counts === null || Array.isArray(counts)) return send(res, 400, { error: 'counts-required' });
      if (!Object.entries(counts).every(([kind, n]) => PLUGIN_EVENTS.has(kind) && Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 1000)) return send(res, 400, { error: 'bad-count' });
      store.countEvents(counts);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/tokens') {
      // One finished run of Claude for a translation check (core 0.20.0); numbers only, or none
      // when Claude told none. Fixed codes: the answer never repeats what the request said.
      const body = await readJson(req);
      if (typeof body?.engine !== 'string' || !CLAUDE_ENGINE.test(body.engine)) return send(res, 400, { error: 'bad-engine' });
      const given = [body.in_tokens, body.out_tokens, body.cache_read, body.cache_write];
      const none = given.every((n) => n === undefined || n === null);
      if (!none && !given.every((n) => Number.isInteger(n) && n >= 0 && n <= MAX_TOKENS_REPORTED)) return send(res, 400, { error: 'bad-tokens' });
      store.tokens({ purpose: 'check', engine: body.engine, ...(none ? {} : { inTokens: body.in_tokens, outTokens: body.out_tokens, cacheRead: body.cache_read, cacheWrite: body.cache_write }) });
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/recent') {
      return send(res, 200, { records: recent.list() });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/recent/')) {
      const r = recent.get(url.pathname.slice('/recent/'.length));
      return r ? send(res, 200, r) : send(res, 404, { error: 'not found' });
    }
    if (req.method === 'POST' && url.pathname === '/cache/clear') {
      const r = store.clear();
      const records = recent.clear();
      log(`cache cleared: ${r.translations} translations, ${r.failures} failed checks, ${records} recent records${store.clearPending ? '; another program reads the database, the file is cleaned later' : ''}`);
      return send(res, 200, { ok: true, ...r });
    }
    if (req.method === 'POST' && url.pathname === '/owner') {
      const body = await readJson(req);
      if (!Number.isInteger(body.pid) || body.pid <= 0) return send(res, 400, { error: 'pid is required' });
      if (ownerPid !== body.pid) log(`owner: ${body.pid}`);
      ownerPid = body.pid;
      return send(res, 200, { ok: true, owner_pid: ownerPid });
    }
    if (req.method === 'POST' && url.pathname === '/relay/report') {
      const body = await readJson(req);
      const error = relay.report(body);
      if (error) return send(res, 400, { error });
      if (body.event === 'problem') log(`relay ${relay.state.problem?.version}: ${relay.state.problem?.kind}`);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/shutdown') {
      const body = await readJson(req);
      send(res, 200, { ok: true });
      setImmediate(() => core.close('shutdown request', body.keep_model !== false));
      return;
    }
    return send(res, 404, { error: 'not found' });
  };

  const server = createServer(async (req, res) => {
    lastRequest = Date.now();
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    try {
      // Only clients on this PC that name this core; never a web page (DNS rebinding, CSRF).
      const host = req.headers.host;
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new HttpError(403, 'wrong Host');
      if (req.headers.origin !== undefined) throw new HttpError(403, 'requests from web pages are refused');
      await handle(req, res, url);
    } catch (e) {
      if (e instanceof HttpError) {
        if (!res.headersSent) send(res, e.code, { error: e.message });
        if (e.code === 401 || e.code === 403) log(`refused ${req.method} ${url.pathname}: ${e.message}`);
        return;
      }
      log(`error ${req.method} ${url.pathname}: ${(e as Error).message}`);
      if (!res.headersSent) send(res, 500, { error: (e as Error).message });
    }
  });

  /**
   * Small regular work (core 0.20.0): documents, prefetched and item texts are stored too, so the
   * limits of the store do not depend on chat requests. Also a clear that another program delayed.
   */
  let trimmedAt = 0;
  const upkeep = () => {
    try {
      if (store.clearPending && store.finishClear()) log('cleared text removed from the database file');
      if (store.puts >= 500 || Date.now() - trimmedAt > 24 * 60 * 60_000) {
        trimmedAt = Date.now();
        store.trim(cfg.cacheMaxEntries);
      }
    } catch (e) {
      log(`store upkeep: ${(e as Error).message}`);
    }
  };
  const idleCheck = setInterval(() => {
    upkeep();
    // While the worker lives, it owns the core: only the model server stops when idle.
    if (ownerPid !== undefined && alive(ownerPid)) return;
    if (Date.now() - lastRequest > cfg.coreIdleMs && engine.queueLength === 0) core.close('idle');
  }, 60_000);
  idleCheck.unref();

  const core: Core = {
    server,
    get port() {
      return port;
    },
    token,
    store,
    engine,
    close(reason: string, keepModel = false) {
      if (closed) return;
      closed = true;
      log(`core stopping: ${reason}${keepModel ? ' (the model server stays)' : ''}`);
      clearInterval(idleCheck);
      shadow?.stop();
      if (!keepModel) backend.stopSync();
      try {
        if (readFileSync(tokenFile, 'utf8') === token) rmSync(tokenFile, { force: true });
      } catch {
        // No token file.
      }
      server.close();
      server.closeAllConnections();
      try {
        store.close();
      } catch {
        // Already closed.
      }
      opts.onExit?.(0);
    },
  };

  return new Promise((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => {
      // Another core already serves the port: this one is not needed.
      log(`core cannot listen on ${cfg.port}: ${e.code ?? e.message}`);
      clearInterval(idleCheck);
      try {
        store.close();
      } catch {
        // Already closed.
      }
      opts.onExit?.(e.code === 'EADDRINUSE' ? 0 : 1);
      reject(e);
    });
    server.listen(cfg.port, '127.0.0.1', () => {
      port = (server.address() as AddressInfo).port;
      // Only the core that owns the port writes the token: a temporary file, then a rename, so a
      // reader never sees half a token (review after step 4).
      const tmp = `${tokenFile}.${process.pid}.tmp`;
      writeFileSync(tmp, token, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, tokenFile);
      log(`core ${VERSION} listening on 127.0.0.1:${port}, pid ${process.pid}, auth ${cfg.auth}${opts.ownerPid ? `, owner ${opts.ownerPid}` : ''}`);
      // Only the core that owns the port changes the store.
      upkeep();
      // Only the core that owns the port takes over a model server of the core before it.
      backend.adopt?.().catch((e: Error) => log(`adopt: ${e.message}`));
      shadow?.start();
      resolve(core);
    });
  });
}
