// The plugin worker (PLAN-plugin.md steps 2 to 4). Orca starts it when the plugin is enabled and
// keeps it running, because the plugin has a status bar item. It owns the core service through
// CoreManager, copies the relay to its stable path, shows the state in the status bar, answers the
// setup panel (`sr.*` requests, types in `protocol.ts`), and offers the commands of the manifest.
//
// The API key of a cloud translator stays in Orca's encrypted secrets (`secrets:own`, OS key
// store) under the name `apiKey`; the worker gives it to the core only in the core's environment,
// in the variable that the core's settings name (`backend.apiKeyEnv`). It is never written to disk.
// Since the review after step 4 the key belongs to one server: `apiKeyOrigin` (also a secret) holds
// the origin of the server it was entered for, and the core gets the key only while the settings
// name that server.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OrcaWorkerApi } from 'orca/worker';
import { loadConfig, originOf, TOKEN_FILE } from '../core/src/config.ts';
import { knownLanguages } from '../core/src/languages/index.ts';
import { VERSION } from '../core/src/version.ts';
import { holderOf, portOfRelaySettings, stopCoresElsewhere } from './core-elsewhere.ts';
import { CoreManager, statusOf, type Health } from './core-manager.ts';
import { coreTranslator, format, loadStrings, safeLocale, type LoadedStrings, type Strings } from './i18n.ts';
import type { CheckGroupsAnswer, CheckStatus, DocumentProblem, PanelState, SaveAnswer, SettingsForm, StringsAnswer, TestAnswer } from './protocol.ts';
import { documentState, folderOfLaunch, localFolders, problemOf } from './documents.ts';
import { RelayKeeper } from './relay-keeper.ts';
import { writeInstruction, RELAY_CFG, RELAY_EXE, RELAY_PLATFORM, RELAY_SUPPORTED, readPluginState, relayConfig, writeIfChanged, writePluginState } from './relay-setup.ts';
import { applyForm, approvedOrigins, formOf, readRaw, readSettings, remoteOrigin, validate, writeSettings } from './settings-form.ts';
import { tokenState } from './panel/token-view.ts';
import { copyToClipboard, diagnosticsText, findClaude, scanServers, type FoundClaude } from './support.ts';
import { check as checkTranslation } from '../core/src/checks.ts';
import { profileFor } from '../core/src/languages/index.ts';
import { CheckJobs, groupRecords, suggestionText, type RecentRecord, type RecentSummary } from './check-job.ts';
import { findClaudeLaunch, runCheck } from './claude-check.ts';
import { nodeProgram, withoutRuntimeSwitches } from './node-program.ts';
import { asCommand, replacementFor, withoutRelay } from './terminal-launch.ts';
import { withWindowsDefaults } from './windows-env.ts';

const SERVER = fileURLToPath(new URL('../core/src/server.ts', import.meta.url));
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SOURCE_INSTRUCTION = join(PLUGIN_ROOT, 'relay', 'instruction.md');
/**
 * The relay is no part of the plugin (plugin 0.10.0): `relay/release.json` names the one that the user
 * downloads from this repository's GitHub release. A development folder may have one built on this PC
 * in the ignored `relay/dist-local/` (`relay/dist.py`), which then wins.
 */
const RELAY_PIN = join(PLUGIN_ROOT, 'relay', 'release.json');
const RELAY_LOCAL = join(PLUGIN_ROOT, 'relay', 'dist-local', RELAY_PLATFORM, RELAY_EXE);
const CHECK_MS = 30_000;
/** The model of the translation check (DESIGN-translation-check.md section 6.2). */
const CHECK_MODEL = 'sonnet';

let timer: NodeJS.Timeout | undefined;
let disposeChecks: (() => void) | undefined;
let disposeRelay: (() => void) | undefined;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const sameFile = (a: string, b: string) => a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase();

/** The language code for Orca's UI language: the exact tag if the core knows it, else its language part. */
function languageOf(locale: string): string {
  const tag = safeLocale(locale).toLowerCase().replace(/_/g, '-');
  const known = new Set(knownLanguages().map((l) => l.code));
  return known.has(tag) ? tag : tag.split('-')[0];
}

/** Runs jobs one after the other (saving, the API key and restarts change the same core). */
function serializer() {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(job: () => Promise<T>): Promise<T> => {
    const p = chain.then(job, job);
    chain = p.catch(() => {});
    return p;
  };
}

function pluginVersion(): string {
  try {
    return String(JSON.parse(readFileSync(join(PLUGIN_ROOT, 'orca-plugin.json'), 'utf8')).version ?? '?');
  } catch {
    return '?';
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  let cfg = loadConfig(process.env);
  const base = () => `http://127.0.0.1:${cfg.port}`;
  const binDir = join(cfg.dataDir, 'bin');
  /** Earlier ports: the one of the last worker, and those that this worker read before. */
  const portsBefore = new Set<number>();
  const lastPort = portOfRelaySettings(join(binDir, RELAY_CFG));
  if (lastPort) portsBefore.add(lastPort);
  const PLUGIN_VERSION = pluginVersion();
  let apiKey: string | null = null;
  let apiKeyOrigin: string | null = null;
  const readKey = async () => {
    try {
      apiKey = await orca.secrets.get('apiKey');
      apiKeyOrigin = apiKey ? await orca.secrets.get('apiKeyOrigin') : null;
    } catch {
      // Keep the key we have.
    }
  };
  await readKey();
  /** The key for the server of the current settings; none for another server. */
  const keyForCore = () =>
    apiKey && apiKeyOrigin && cfg.backend.type === 'openai-compatible' && originOf(cfg.backend.baseUrl) === apiKeyOrigin ? apiKey : null;
  const serial = serializer();

  // Texts in Orca's UI language: the panel reports the locale; until then the last one known.
  let strings: Strings = (await loadStrings({ pluginRoot: PLUGIN_ROOT, dataDir: cfg.dataDir, locale: readPluginState(cfg.dataDir).locale })).strings;
  const t = (key: string, vars?: Record<string, string | number>) => format(strings[key] ?? key, vars);

  const readToken = () => {
    try {
      return readFileSync(join(cfg.dataDir, TOKEN_FILE), 'utf8').trim();
    } catch {
      // No token file: the core answers 401 (or serves it with auth: transition).
      return '';
    }
  };

  /** A time limit, and the cancel of the caller when there is one. */
  const within = (timeoutMs: number, signal?: AbortSignal) => (signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs));

  /** The core's health; with the token, so it holds the details (core 0.13). */
  const health = async (signal?: AbortSignal): Promise<Health | undefined> => {
    const token = readToken();
    try {
      const r = await fetch(`${base()}/health`, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: within(2000, signal) });
      return r.ok ? ((await r.json()) as Health) : { name: 'unknown' };
    } catch {
      return undefined;
    }
  };

  /** A request with the core's token; status 0 when the core does not answer. */
  const request = async (path: string, body: unknown, timeoutMs = 5000, signal?: AbortSignal): Promise<{ status: number; json: any }> => {
    const token = readToken();
    try {
      const r = await fetch(`${base()}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
        signal: within(timeoutMs, signal),
      });
      let json: any;
      try {
        json = await r.json();
      } catch {
        json = undefined;
      }
      return { status: r.status, json };
    } catch {
      return { status: 0, json: undefined };
    }
  };

  /** Reports counts to the core; a core that restarts just now gets them a little later. */
  const reportLater = async (path: string, body: unknown): Promise<void> => {
    for (let i = 0; i < 10; i++) {
      // 400: the core understood it and does not want it. A core that is just replaced answers
      // nothing, knows another token (401) or does not know the request yet (404).
      const { status } = await request(path, body);
      if (status === 200 || status === 400) return;
      await new Promise((r) => setTimeout(r, 2000));
    }
    orca.log(`${path}: the core does not answer, a report is lost`);
  };

  const manager = new CoreManager({
    version: VERSION,
    ownerPid: process.pid,
    health,
    post: async (path, body) => (await request(path, body)).status,
    spawnCore() {
      const env: Record<string, string | undefined> = {
        // Orca gives workers a reduced environment; the GPU tools need the standard folders.
        ...withWindowsDefaults(withoutRuntimeSwitches(process.env)),
        // Orca's own executable runs the core as Node (verified in step 0): users need no Node.
        ELECTRON_RUN_AS_NODE: '1',
        SOLOMONS_RING_OWNER_PID: String(process.pid),
        // The port that this worker uses, also after a return to the old one.
        SOLOMONS_RING_PORT: String(cfg.port),
      };
      const key = keyForCore();
      if (key && cfg.backend.type === 'openai-compatible') env[cfg.backend.apiKeyEnv] = key;
      const program = nodeProgram({ execPath: process.execPath, bun: process.versions.bun, path: process.env.PATH });
      if (!program) throw new Error('no program that can run the core: neither Orca nor Node was found');
      const child = spawn(program, ['--disable-warning=ExperimentalWarning', SERVER], {
        cwd: cfg.dataDir,
        env,
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      });
      let ended = false;
      child.on('error', (e) => {
        ended = true;
        orca.log(`cannot start the core: ${e.message}`);
      });
      child.on('exit', () => (ended = true));
      child.unref();
      return {
        ended: () => ended,
        kill: () => {
          if (ended) return;
          orca.log(`the core (pid ${child.pid}) does not answer after its start: ended`);
          try {
            child.kill('SIGKILL');
          } catch {
            // It ended just now.
          }
        },
      };
    },
    holder: () => holderOf(cfg.dataDir),
    stopElsewhere: () => stopCoresElsewhere({ dataDir: cfg.dataDir, port: cfg.port, before: portsBefore, log: (msg) => orca.log(msg) }),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (msg) => orca.log(msg),
  });

  // The relay at its stable path, for Orca's Command setting (step 4). The relay is for Windows and macOS.
  const relayPath = join(binDir, RELAY_EXE);
  const relay = new RelayKeeper({
    binDir,
    pinFile: RELAY_PIN,
    localExe: RELAY_LOCAL,
    platform: RELAY_PLATFORM,
    log: (msg) => orca.log(msg),
    onReplaced: () => {
      // Chats that run now keep the old relay: the status bar and the panel say so.
      try {
        writePluginState(cfg.dataDir, { ...readPluginState(cfg.dataDir), relayUpdatedAt: Date.now() });
      } catch (e) {
        orca.log(`${(e as Error).message}`);
      }
    },
    onChange: () => {
      // The new relay may find another Claude.
      claudeSeen = { at: 0, value: null };
      void show();
    },
  });
  disposeRelay = () => relay.dispose();
  const writeRelaySettings = () => {
    if (!RELAY_SUPPORTED) return;
    try {
      const text = relayConfig({ dataDir: cfg.dataDir, binDir, port: cfg.port, ...readPluginState(cfg.dataDir) });
      if (writeIfChanged(join(binDir, RELAY_CFG), text)) orca.log('relay settings written');
    } catch (e) {
      orca.log(`relay settings: ${(e as Error).message}`);
    }
  };
  /** What the instruction for Claude depends on. */
  const instructionOptions = () => ({ autoDocuments: readPluginState(cfg.dataDir).autoDocuments, language: cfg.language });
  // The instruction and the settings do not depend on the relay: it may come later.
  const setupRelay = () => {
    if (!RELAY_SUPPORTED) return;
    try {
      writeInstruction({ sourceInstruction: SOURCE_INSTRUCTION, binDir, ...instructionOptions() });
    } catch (e) {
      orca.log(`instruction: ${(e as Error).message}`);
    }
    writeRelaySettings();
    relay.start();
  };

  // What the relay would start as Claude Code, asked at most every 30 s (the panel polls).
  let claudeSeen: { at: number; value: FoundClaude | null } = { at: 0, value: null };
  const claudeFound = async () => {
    if (Date.now() - claudeSeen.at > CHECK_MS) claudeSeen = { at: Date.now(), value: (await relay.ready()) ? await findClaude(relayPath) : null };
    return claudeSeen.value;
  };
  setupRelay();

  // New Claude terminals start the real Claude instead of the relay, so Orca gives them its MCP
  // servers (`terminal-launch.ts`). The hook has 2 s: it uses the last answer of the relay and asks
  // again in the background when that answer is old. Chats never reach this hook.
  if (RELAY_SUPPORTED) {
    claudeFound().catch(() => {});
    orca.hooks.on('agent.launch.before', (event, next) => {
      // The document tool serves the folders where agents work. Never waits: the hook has 2 s.
      const folder = folderOfLaunch(event.workspaceId);
      if (folder) void reportLater('/documents/folder', { folder });
      if (event.agent !== 'claude') return next();
      if (Date.now() - claudeSeen.at > CHECK_MS) claudeFound().catch(() => {});
      const replacement = replacementFor(claudeSeen.value, process.env.PATH);
      const command = replacement ? withoutRelay(event.command, relayPath, replacement) : null;
      if (command === null) return next();
      // Never the command itself in the log: it may hold the user's first prompt.
      orca.log(`new Claude terminal: started ${replacement === 'claude' ? 'claude' : 'Claude by its full path'} instead of the relay`);
      return next({ ...event, command });
    });
  }

  const show = async () => {
    const s = statusOf(manager.state, t, {
      paused: readPluginState(cfg.dataDir).paused,
      relayProblem: manager.state.kind === 'ready' && Boolean(manager.state.health.relay?.problem),
      relayUpdated: readPluginState(cfg.dataDir).relayUpdatedAt !== undefined,
    });
    try {
      await orca.host.call('statusBar.update', { id: 'status', text: s.text, icon: s.icon, tone: s.tone, tooltip: s.tooltip });
    } catch (e) {
      orca.log(`status bar: ${(e as Error).message}`);
    }
  };

  // The workspaces of Orca are folders of work too: a chat of another agent goes neither through the
  // relay nor through the launch hook. Needs the capability `workspace:read`; without it, nothing.
  let workspacesAt = 0;
  const reportWorkspaces = async () => {
    if (Date.now() - workspacesAt < 5 * 60_000) return;
    workspacesAt = Date.now();
    try {
      const folders = localFolders(await orca.host.call('workspace.list', {}));
      if (folders.length) void reportLater('/documents/folder', { folders });
    } catch (e) {
      if ((e as { code?: string }).code === 'capability_denied') workspacesAt = Infinity;
    }
  };

  // The answer to a refused document names the tab and the section as the user sees them. The core
  // keeps the names; a new core and new texts get them again.
  let labelsSent = '';
  const sendLabels = async () => {
    if (manager.state.kind !== 'ready') return;
    const labels = { tab: t('tab.manage'), section: t('docs.title') };
    const key = JSON.stringify([manager.state.health.pid, labels]);
    if (key !== labelsSent && (await request('/documents/labels', labels)).status === 200) labelsSent = key;
  };

  const check = async () => {
    void reportWorkspaces();
    const h = await health();
    // Our core, owned by us: only refresh the status. Anything else: ensure() decides.
    if (h?.name === 'solomons-ring-core' && h.version === VERSION && h.owner_pid === process.pid) {
      manager.refresh(h);
    } else {
      await manager.ensure();
    }
    await sendLabels();
    await show();
  };

  const restartCore = async (change?: () => (() => void) | void) => {
    const s = await manager.restart(change);
    await show();
    return s;
  };

  /** Reads the settings and the key again, rewrites the relay settings, restarts the core. */
  const reloadAndRestart = () =>
    // The core's records end with it, and the language may change: a running check stops, and no
    // new one starts before the restart has ended.
    checks.maintain(async () => {
      await readKey();
      return restartCore(() => {
        const old = cfg;
        const use = (next: typeof cfg) => {
          portsBefore.add(cfg.port);
          cfg = next;
          writeRelaySettings();
          try {
            if (RELAY_SUPPORTED) writeInstruction({ sourceInstruction: SOURCE_INSTRUCTION, binDir, ...instructionOptions() });
          } catch (e) {
            orca.log(`instruction: ${(e as Error).message}`);
          }
        };
        use(loadConfig(process.env));
        // Only the port decides whether a core can start: with every other setting it starts and
        // names its problems, and it reads the settings file itself.
        return cfg.port === old.port ? undefined : () => use({ ...cfg, port: old.port });
      });
    });

  // ---------------------------------------------------------------------------------------------
  // The setup panel
  // ---------------------------------------------------------------------------------------------

  const panelState = async (): Promise<PanelState> => {
    const relayView = relay.view();
    const h = await health();
    if (h?.name === 'solomons-ring-core' && manager.state.kind === 'ready') manager.refresh(h);
    const raw = readRaw(cfg.settingsFile);
    const b = h?.backend;
    let protection: PanelState['apiKey']['protection'] = 'unknown';
    try {
      protection = (await orca.host.call('secrets.protection', {})).status;
    } catch {
      // Older Orca: unknown.
    }
    const remoteUrl = b?.remote ? (b.base_url ?? b.url ?? null) : null;
    let host: string | null = null;
    try {
      host = remoteUrl ? new URL(remoteUrl).host : null;
    } catch {
      host = null;
    }
    const seen = h?.relay;
    const state = manager.state;
    return {
      versions: { plugin: PLUGIN_VERSION, core: h?.version ?? VERSION, relay: relayView.version },
      core: state.kind === 'ready' ? { kind: 'ready', version: h?.version ?? state.health.version, ...(state.note ? { note: state.note } : {}) } : state.kind === 'failed' ? { kind: 'failed', reason: state.reason } : { kind: 'starting' },
      backend: b
        ? {
            type: b.type ?? '?',
            state: b.state ?? '?',
            remote: Boolean(b.remote),
            host,
            lastError: b.last_error ?? null,
            hint: b.hint ?? null,
            notReady: h?.translate_ready === false ? (h.not_ready ?? 'unknown') : null,
          }
        : null,
      languages: knownLanguages(),
      form: formOf(raw, cfg, languageOf(readPluginState(cfg.dataDir).locale)),
      fresh: !cfg.configured,
      approved: approvedOrigins(raw),
      settingsFile: cfg.settingsFile,
      settingsProblems: h?.settings?.problems ?? cfg.settingsProblems,
      apiKey: { set: Boolean(apiKey), origin: apiKey ? apiKeyOrigin : null, protection },
      relay: {
        path: asCommand(relayPath),
        ...relayView,
        ...(RELAY_SUPPORTED ? {} : { install: 'unsupported' as const }),
        // The first start of a relay can take a while: the panel does not wait for it.
        claude: RELAY_SUPPORTED && !relayView.checking ? await claudeFound() : null,
      },
      seen: {
        version: seen?.version ?? null,
        lastChatAt: seen?.last_chat_at ?? null,
        chats: seen?.chats ?? 0,
        path: seen?.path ?? null,
        isCopy: seen?.path ? sameFile(seen.path, relayPath) : null,
        problem: seen?.problem ?? null,
      },
      relayUpdatedAt: readPluginState(cfg.dataDir).relayUpdatedAt ?? null,
      switches: (({ paused, fold, autoDocuments }) => ({ paused, fold, autoDocuments }))(readPluginState(cfg.dataDir)),
      documents: h?.name === 'solomons-ring-core' ? documentState((await getCore('/documents', 2000)).json, cfg.port) : null,
      tokens: tokenState(h),
      check: { ...checks.brief(), askedAt: checkAskedAt },
    };
  };

  // The texts of one language are made once per worker run (a translation takes a while).
  const stringsCache = new Map<string, Promise<LoadedStrings>>();
  orca.panels.handle('sr.strings', async (input): Promise<StringsAnswer> => {
    // The tag becomes part of a file name: only a valid tag (review after step 4).
    const locale = safeLocale(isObject(input) ? input.locale : undefined);
    const ps = readPluginState(cfg.dataDir);
    if (ps.locale !== locale) writePluginState(cfg.dataDir, { ...ps, locale });
    let loaded = stringsCache.get(locale);
    if (!loaded) {
      const h = await health();
      // Only a translator on this PC translates the panel's texts.
      const ready = h?.name === 'solomons-ring-core' && h.translate_ready !== false && h.backend?.remote === false;
      loaded = loadStrings({
        pluginRoot: PLUGIN_ROOT,
        dataDir: cfg.dataDir,
        locale,
        coreLanguage: ready ? h?.language : undefined,
        translate: ready ? coreTranslator(request) : undefined,
      });
      stringsCache.set(locale, loaded);
      // An English result is not kept: the translator may work at the next opening.
      loaded.then((l) => l.source === 'english' && stringsCache.delete(locale)).catch(() => stringsCache.delete(locale));
    }
    // A translation of the texts takes a while: the panel shows English at once and asks again
    // (review after step 4: it showed only a spinner, for minutes).
    const l = await Promise.race([loaded.catch(() => undefined), new Promise<undefined>((r) => setTimeout(r, 1500))]);
    if (!l) {
      const now = await loadStrings({ pluginRoot: PLUGIN_ROOT, dataDir: cfg.dataDir, locale });
      return { strings: now.strings, source: now.source, userFile: now.userFile, pending: stringsCache.has(locale) };
    }
    strings = l.strings;
    await sendLabels();
    await show();
    return { strings: l.strings, source: l.source, userFile: l.userFile };
  });

  orca.panels.handle('sr.state', async () => panelState());

  orca.panels.handle('sr.test', async (): Promise<TestAnswer> => {
    const english = (await loadStrings({ pluginRoot: PLUGIN_ROOT, dataDir: cfg.dataDir, locale: 'en' })).strings;
    const sample = english['check.translator.sample'];
    const t0 = Date.now();
    const r = await request('/translate/items', { items: [sample], session: 'setup-panel', deadline_ms: 90_000 }, 100_000);
    if (r.status !== 200) return { ok: false, error: r.status === 0 ? 'no answer' : `HTTP ${r.status}${r.json?.error ? `: ${r.json.error}` : ''}` };
    const item = r.json?.items?.[0];
    if (!item?.translated) return { ok: false, status: String(r.json?.status ?? '?') };
    return { ok: true, text: String(item.text), ms: Date.now() - t0 };
  });

  // Every field must be a string of a sane length (review after step 4).
  const MAX_FIELD = 4096;
  const formFrom = (f: Record<string, unknown>): SettingsForm | null => {
    const keys = ['language', 'baseUrl', 'model', 'extraBody', 'server', 'modelFile', 'draftModel', 'url'] as const;
    if (f.type !== 'openai-compatible' && f.type !== 'llama-server') return null;
    for (const k of keys) if (typeof f[k] !== 'string' || (f[k] as string).length > MAX_FIELD) return null;
    const s = (k: (typeof keys)[number]) => f[k] as string;
    return {
      language: s('language'),
      type: f.type,
      baseUrl: s('baseUrl'),
      model: s('model'),
      extraBody: s('extraBody'),
      server: s('server'),
      modelFile: s('modelFile'),
      draftModel: s('draftModel'),
      url: s('url'),
    };
  };

  orca.panels.handle('sr.save', (input): Promise<SaveAnswer> =>
    serial(async () => {
      const form = isObject(input) && isObject(input.form) ? formFrom(input.form) : null;
      if (!form) return { ok: false, problems: ['invalid request'] };
      const current = readSettings(cfg.settingsFile);
      // A file that cannot be read may hold the user's settings: never overwrite it.
      if ('unreadable' in current) return { ok: false, problems: ['settings.unreadable', current.unreadable] };
      // Consent is stored as the server's origin; the core refuses other servers outside this PC.
      const origin = remoteOrigin(form);
      const approved = origin !== null && approvedOrigins(current.raw).includes(origin);
      if (origin && !approved && isObject(input) && input.consent !== true) return { ok: false, problems: ['settings.needConsent'] };
      const applied = applyForm(current.raw, form, origin && !approved ? origin : undefined);
      if ('error' in applied) return { ok: false, problems: ['settings.badJson'] };
      const problems = validate(applied.raw, cfg.settingsFile, cfg.dataDir);
      if (problems.length > 0) return { ok: false, problems };
      writeSettings(cfg.settingsFile, applied.raw);
      orca.log(`settings saved from the panel${origin && !approved ? ` (approved ${origin})` : ''}`);
      stringsCache.clear();
      const st = await reloadAndRestart();
      return { ok: st.kind === 'ready', saved: true, problems: st.kind === 'failed' ? [st.reason] : [], state: await panelState() };
    }),
  );

  orca.panels.handle('sr.apiKey', (input) =>
    serial(async () => {
      // A malformed request changes nothing (it used to delete the key).
      if (!isObject(input) || typeof input.key !== 'string' || input.key.length > MAX_FIELD) return panelState();
      const key = input.key.trim();
      if (key) {
        // The key belongs to the server named in the form; the core gets it only for that server.
        const origin = typeof input.baseUrl === 'string' ? originOf(input.baseUrl.trim()) : '';
        if (!origin) return panelState();
        await orca.secrets.set('apiKey', key);
        await orca.secrets.set('apiKeyOrigin', origin);
        orca.log(`API key stored for ${origin}`);
      } else {
        await orca.secrets.delete('apiKey');
        await orca.secrets.delete('apiKeyOrigin');
        orca.log('API key removed');
      }
      if (cfg.backend.type === 'openai-compatible') await reloadAndRestart();
      else await readKey();
      return panelState();
    }),
  );

  const setSwitch = async (change: { paused?: boolean; fold?: boolean; autoDocuments?: boolean }) => {
    const ps = readPluginState(cfg.dataDir);
    // First the instruction: when it cannot be written, the switch stays and the panel shows why.
    if (change.autoDocuments !== undefined && RELAY_SUPPORTED) {
      writeInstruction({ sourceInstruction: SOURCE_INSTRUCTION, binDir, ...instructionOptions(), autoDocuments: change.autoDocuments });
    }
    try {
      writePluginState(cfg.dataDir, { ...ps, ...change });
    } catch (e) {
      // Both files say the same: the instruction goes back to what the switch still shows.
      if (change.autoDocuments !== undefined && RELAY_SUPPORTED) writeInstruction({ sourceInstruction: SOURCE_INSTRUCTION, binDir, ...instructionOptions() });
      throw e;
    }
    writeRelaySettings();
    await show();
  };

  orca.panels.handle('sr.switch', async (input) => {
    if (isObject(input)) {
      await setSwitch({
        ...(typeof input.paused === 'boolean' ? { paused: input.paused } : {}),
        ...(typeof input.fold === 'boolean' ? { fold: input.fold } : {}),
        ...(typeof input.autoDocuments === 'boolean' ? { autoDocuments: input.autoDocuments } : {}),
      });
    }
    return panelState();
  });

  // The section "Documents": stop a run, allow a refused document, take a permission back.
  orca.panels.handle('sr.documents', async (input) => {
    let problem: DocumentProblem | null = null;
    if (isObject(input)) {
      if (typeof input.cancel === 'string') problem = problemOf(await request('/documents/cancel', { id: input.cancel }));
      else if (typeof input.allow === 'string') problem = problemOf(await request('/documents/allow', { id: input.allow, ...(typeof input.folder === 'string' ? { folder: input.folder } : {}) }));
      else if (typeof input.remove === 'string') problem = problemOf(await request('/documents/remove', { path: input.remove }));
    }
    return { state: await panelState(), problem };
  });

  // Downloads the relay, or replaces the one at the path. It answers at once: the download can take
  // longer than the panel waits, so the panel follows `relay.working`.
  orca.panels.handle('sr.relayInstall', async (input) => {
    if (RELAY_SUPPORTED) relay.install(isObject(input) && typeof input.replace === 'string' ? input.replace : undefined);
    return panelState();
  });

  // Copies only the relay's path, as the Command setting needs it (review after step 4). Never a path
  // without a relay that can run: with it, no Claude chat would start.
  orca.panels.handle('sr.copy', async () => {
    if (!(await relay.ready())) return { ok: false, error: t('relay.missing.short') };
    try {
      await copyToClipboard(asCommand(relayPath));
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });

  orca.panels.handle('sr.scan', async () => ({ servers: await scanServers() }));

  const diagnostics = async () =>
    diagnosticsText({
      pluginVersion: PLUGIN_VERSION,
      hostApi: `${orca.api.major}.${orca.api.minor}`,
      coreVersion: VERSION,
      relayCopy: { path: relayPath, version: relay.view().version, install: relay.view().install },
      health: await health(),
      pluginState: readPluginState(cfg.dataDir),
      settingsFile: cfg.settingsFile,
      dataDir: cfg.dataDir,
    });

  orca.panels.handle('sr.diagnostics', async () => {
    try {
      await copyToClipboard(await diagnostics());
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });

  orca.panels.handle('sr.clearProblem', async () => {
    await request('/relay/report', { event: 'clear' });
    await check();
    return panelState();
  });

  // The user has read that open chats keep the old relay.
  orca.panels.handle('sr.relayNotice', async () => {
    const { relayUpdatedAt: _closed, ...ps } = readPluginState(cfg.dataDir);
    writePluginState(cfg.dataDir, ps);
    await show();
    return panelState();
  });

  orca.panels.handle('sr.restart', () =>
    serial(async () => {
      await reloadAndRestart();
      return panelState();
    }),
  );

  /** Clears the stored translations: also the check, which keeps a copy of its texts here. */
  const clearStored = () => {
    checkAskedAt = null;
    return checks.clear(async () => (await request('/cache/clear', {})).status);
  };
  orca.panels.handle('sr.clearCache', async () => ({ ok: (await clearStored()) === 200 }));

  // The translation check of the panel (plugin 0.7.0, DESIGN-translation-check.md version 3):
  // `sr.check.groups` lists the recent replies, `sr.check.start` starts one check in the
  // background, the panel follows it with `sr.check.status`, `sr.check.cancel` stops it. Only
  // `sr.check.start` sends text to Claude, and only the records that the panel names.
  const getCore = async (path: string, timeoutMs = 5000, signal?: AbortSignal): Promise<{ status: number; json: any }> => {
    const token = readToken();
    // The records hold reply text: never without the token.
    if (!token) return { status: 401, json: undefined };
    try {
      const r = await fetch(`${base()}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: within(timeoutMs, signal) });
      return { status: r.status, json: await r.json().catch(() => undefined) };
    } catch {
      return { status: 0, json: undefined };
    }
  };
  const checks = new CheckJobs({
    language: () => {
      const lang = profileFor(cfg.language);
      return { name: lang.name, hardProblems: (src, proposed) => checkTranslation(src, proposed, [], false, lang).hard };
    },
    fetchRecord: async (id, signal) => {
      const r = await getCore(`/recent/${encodeURIComponent(id)}`, 5000, signal);
      if (r.status === 200 && Array.isArray(r.json?.pieces)) return r.json as RecentRecord;
      return r.status === 0 ? 'no-core' : 'records-expired';
    },
    run: async ({ system, prompt, schema, signal }) => {
      if (!(await relay.ready())) return { ok: false, reason: 'relay-missing' };
      const found = await findClaudeLaunch(relayPath, signal);
      if (!found.ok) return { ok: false, reason: found.reason };
      const r = await runCheck({ launch: found.launch, model: CHECK_MODEL, system, prompt, schema, timeoutMs: 120_000, signal });
      orca.log(`translation check: ${r.ok ? 'answer' : r.reason} after ${r.ms} ms`);
      // The tokens of Claude, also of a run that failed or was stopped; without numbers it counts as
      // a call without numbers.
      if (r.started) {
        const u = r.usage;
        void reportLater('/tokens', { engine: `claude-code/${CHECK_MODEL}`, ...(u ? { in_tokens: u.input, out_tokens: u.output, cache_read: u.cacheRead, cache_write: u.cacheWrite } : {}) });
      }
      return { ok: r.ok, reason: r.reason, structured: r.structured, usage: r.usage, ended: r.ended };
    },
    translate: async (texts, signal) => {
      // Only this version surely knows `store: false`; an older core would store the text.
      if ((await health(signal))?.version !== VERSION) return null;
      const r = await request('/translate/items', { items: texts, session: 'translation-check', store: false, deadline_ms: 60_000 }, 70_000, signal);
      if (r.status !== 200 || !Array.isArray(r.json?.items)) return null;
      return (r.json.items as Array<{ text: string; translated: boolean }>).map((i) => (i.translated ? i.text : null));
    },
    report: (counts) => {
      void reportLater('/events', { counts });
    },
  });
  disposeChecks = () => checks.dispose();

  const checkGroupsNow = async (): Promise<CheckGroupsAnswer> => {
    const before = checks.brief().clears;
    const r = await getCore('/recent');
    const { clears } = checks.brief();
    // Read around a clear: the list may still hold old texts. The end of the clear changes the
    // count, so the panel loads the list again.
    if (clears !== before || (checks.maintenance && r.status === 200)) return { groups: [], clears };
    if (r.status !== 200 || !Array.isArray(r.json?.records)) return { groups: [], error: r.status === 0 ? 'no-core' : `http-${r.status}`, clears };
    return { groups: groupRecords(r.json.records as RecentSummary[]), clears };
  };
  /**
   * When the command asked the person to choose a reply: the panel then opens its check tab and
   * says so (`sr.check.seen`), so that a panel that opens later does not do it again.
   */
  let checkAskedAt: number | null = null;
  orca.panels.handle('sr.check.seen', async (input) => {
    if (isObject(input) && input.at === checkAskedAt) checkAskedAt = null;
    return null;
  });
  orca.panels.handle('sr.check.groups', checkGroupsNow);
  orca.panels.handle('sr.check.start', async (input): Promise<CheckStatus> => checks.start(isObject(input) ? input.ids : undefined));
  try {
    // Needs the command in the manifest (plugin 0.7.0); an older approval leaves it out.
    orca.commands.register('solomons-ring.checkLast', async () => {
      const s = suggestionText(await checkGroupsNow());
      if (s.ready) checkAskedAt = Date.now();
      return t(s.key, s.vars);
    });
  } catch (e) {
    orca.log(`command solomons-ring.checkLast: ${(e as Error).message}`);
  }
  orca.panels.handle('sr.check.status', async (): Promise<CheckStatus> => checks.status());
  // Only with the id of the job: a request without one stops nothing.
  orca.panels.handle('sr.check.cancel', async (input): Promise<CheckStatus> => (isObject(input) && typeof input.id === 'string' ? checks.cancel(input.id) : checks.status()));

  // ---------------------------------------------------------------------------------------------
  // Commands (titles in the manifest; results in the user's language)
  // ---------------------------------------------------------------------------------------------

  orca.commands.register('solomons-ring.restartCore', async () => {
    const s = await serial(reloadAndRestart);
    return s.kind === 'ready' ? t('check.core.ok', { version: VERSION }) : t('check.core.failed', { reason: s.kind === 'failed' ? s.reason : t('check.core.starting') });
  });

  orca.commands.register('solomons-ring.clearCache', async () => {
    const status = await clearStored();
    return status === 200 ? t('help.done') : `HTTP ${status}`;
  });

  orca.commands.register('solomons-ring.togglePause', async () => {
    const paused = !readPluginState(cfg.dataDir).paused;
    await setSwitch({ paused });
    return t(paused ? 'cmd.paused' : 'cmd.resumed');
  });

  orca.commands.register('solomons-ring.toggleFold', async () => {
    const fold = !readPluginState(cfg.dataDir).fold;
    await setSwitch({ fold });
    return t(fold ? 'cmd.foldOn' : 'cmd.foldOff');
  });

  orca.commands.register('solomons-ring.diagnostics', async () => {
    try {
      await copyToClipboard(await diagnostics());
      return t('cmd.diagnostics');
    } catch (e) {
      return (e as Error).message;
    }
  });

  // Not awaited: Orca ends a worker that is not ready within 10 s, and a core that does not come up
  // takes 20 s to be given up. The panel and the status bar then show the reason.
  const checkNow = () => {
    check().catch((e) => orca.log(`check: ${(e as Error).message}`));
  };
  await show();
  checkNow();
  timer = setInterval(checkNow, CHECK_MS);
}

export function deactivate(): void {
  // The core keeps running: without its owner it ends after its idle time, and the next worker
  // finds it. The relay copy stays, so Orca's Command setting keeps working.
  clearInterval(timer);
  // A running translation check stops with its Claude process.
  disposeChecks?.();
  // A download of the relay stops too; the relay at the path stays as it is.
  disposeRelay?.();
}
