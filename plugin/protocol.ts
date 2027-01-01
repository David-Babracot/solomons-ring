// What the setup panel and the worker say to each other (`plugin.request` names `sr.*`). Types only:
// the panel imports them with `import type`, so nothing of the worker runs in the panel.

/** Why the relay could not be downloaded or installed; fixed codes, the panel has a text for each. */
export type RelayProblem =
  | 'offline' // no connection, or it broke
  | 'timeout'
  | 'server' // GitHub answered with an error
  | 'wrong-file' // size, checksum or kind of the file
  | 'blocked' // the system does not let the new program start
  | 'in-use' // Windows does not replace a program that runs
  | 'changed' // another program changed the file at the path meanwhile
  | 'link' // a link lies at the path
  | 'no-rights'
  | 'no-hard-link'
  | 'bad-pin' // relay/release.json cannot be used
  | 'cancelled'
  | 'failed';

export type BackendType = 'openai-compatible' | 'llama-server';

/** The settings that the panel shows (`settings-form.ts` maps them to the core's settings file). */
export interface SettingsForm {
  language: string;
  type: BackendType;
  /** openai-compatible */
  baseUrl: string;
  model: string;
  /** JSON object text; empty: none. */
  extraBody: string;
  /** llama-server */
  server: string;
  modelFile: string;
  draftModel: string;
  url: string;
}

export type TokenPurpose = 'chat' | 'question' | 'document' | 'check' | 'other' | 'unknown';

/** Tokens of one purpose, as the core counts them (core 0.20.0). */
export interface TokenRow {
  purpose: TokenPurpose;
  /** True: Claude (a translation check); false: the translator. */
  claude: boolean;
  calls: number;
  in_tokens: number;
  out_tokens: number;
  cache_read: number;
  cache_write: number;
  uncounted: number;
}

/** `rateLimited`: how often the translator refused a request because of its request limit. */
export type TokenState = Record<'today' | 'last_7_days' | 'last_30_days', { rows: TokenRow[]; rateLimited: number }>;

/** The document tool, as the core reports it (core 0.21.0, `GET /documents`). */
export interface DocumentState {
  running: { id: string; name: string; folder: string; running: boolean; done: number; total: number }[];
  /**
   * Refused documents that the user can allow: only the file, or one of `choices` (its folder, then
   * the folders above it; core 0.22.0).
   */
  blocked: { id: string; name: string; folder: string; scope: 'folder' | 'file'; choices: string[] }[];
  /** Folders and files that the user allowed. */
  approved: string[];
  /** A permission could not be stored yet: it would change back with the next start of the core. */
  unsaved: boolean;
  /** The core's port when Orca cannot reach the document tool there. */
  wrongPort: number | null;
}

/** Why a press in the section "Documents" did not do what the user asked. */
export type DocumentProblem = 'changed' | 'unknown' | 'not-saved' | 'failed';

export interface DocumentAnswer {
  state: PanelState;
  problem: DocumentProblem | null;
}

export interface PanelState {
  versions: { plugin: string; core: string; relay: string | null };
  /** note: the core runs, but not as the user asked (for example with the old port). */
  core: { kind: 'ready' | 'starting' | 'failed'; version?: string; reason?: string; note?: string };
  /**
   * The translator as the core reports it; null while the core does not run. `notReady`: why the
   * settings do not let it work (`unconfigured`, `incomplete`, `not-approved`, `insecure-key`);
   * then chats run unchanged (core 0.12).
   */
  backend: { type: string; state: string; remote: boolean; host: string | null; lastError: string | null; hint: string | null; notReady: string | null } | null;
  languages: { code: string; name: string }[];
  form: SettingsForm;
  /** True when no settings file exists yet: the form shows proposals, nothing is saved. */
  fresh: boolean;
  /** Servers outside this PC that the user approved (origins). */
  approved: string[];
  settingsFile: string;
  settingsProblems: string[];
  /** origin: the server that the stored key belongs to; the key is sent only there. */
  apiKey: { set: boolean; origin: string | null; protection: 'os-keyring' | 'unavailable' | 'unknown' };
  /** claude: what the relay copy would start (null: the relay could not say). */
  relay: {
    path: string;
    /**
     * What lies at the path (plugin 0.10.0): `current`: the relay of this plugin version; `older`:
     * another published one, which still works; `unknown`: a file that this repository did not
     * publish, or a damaged one; `blocked`: a published one that the system does not let start;
     * `link`: no plain file, or one that is too large; `unsupported`: no relay for this system.
     */
    install: 'current' | 'older' | 'missing' | 'unknown' | 'blocked' | 'link' | 'unsupported';
    version: string | null;
    /** The relay that the button installs, and its size in bytes. */
    offered: string | null;
    size: number | null;
    /** A known relay lies there, and its first start has not answered yet. */
    checking: boolean;
    /** The checksum of an unknown file: the button replaces only the file that the user saw. */
    file: string | null;
    /** A download or an installation runs: its bytes. */
    working: { done: number; total: number } | null;
    /** Why the last attempt failed (the codes above). */
    problem: RelayProblem | null;
    claude: { found: boolean; kind?: string; program?: string } | null;
  };
  /** What the relay reported (core 0.11.1); isCopy: the last chat used the plugin's copy. */
  seen: {
    version: string | null;
    lastChatAt: number | null;
    chats: number;
    path: string | null;
    isCopy: boolean | null;
    problem: { at: number; kind: string; version: string } | null;
  };
  switches: { paused: boolean; fold: boolean; autoDocuments: boolean };
  /** When an update replaced the relay, until the user closes the notice: open chats keep the old one. */
  relayUpdatedAt: number | null;
  /** Null: the core does not run, or it is older than 0.21.0. */
  documents: DocumentState | null;
  /** Null: the core does not run, or it is older than 0.20.0. */
  tokens: TokenState | null;
  /**
   * The translation check, so that the panel sees a change that it did not make itself: the last
   * job, a count that changes when the list and the texts in the panel are old (the stored
   * translations were cleared, or the core restarted), and when the command asked to choose a reply.
   */
  check: { id: string | null; state: CheckStatus['state']; clears: number; askedAt: number | null };
}

export interface StringsAnswer {
  strings: Record<string, string>;
  source: 'english' | 'plugin' | 'user' | 'translated';
  userFile: string;
  /** A translation of the texts runs in the background: ask again later. */
  pending?: boolean;
}

export interface TestAnswer {
  ok: boolean;
  text?: string;
  ms?: number;
  status?: string;
  error?: string;
}

/** Recent translated blocks of one chat that belong together (the translation check, plugin 0.7.0). */
export interface CheckGroup {
  key: string;
  ids: string[];
  session: string;
  folder: string;
  /** Time of the newest and of the oldest record. */
  at: number;
  oldest: number;
  pieces: number;
  shown: number;
  first: string;
}

/** `clears`: the count of `PanelState.check` for which this list was read. */
export interface CheckGroupsAnswer {
  groups: CheckGroup[];
  error?: string;
  clears: number;
}

export interface CheckFinding {
  piece: string;
  problem: 'meaning' | 'unclear';
  english: string;
  shown: string;
  explanation: string;
  /** False: the explanation is the checker's English (no local translator, or it failed). */
  explanationTranslated: boolean;
  proposed: string;
  /** The proposal changes code spans or protected names. */
  warning: boolean;
  /**
   * The short form of the finding (plugin 0.7.0, UX review): the English phrase, the wrong part of
   * the shown translation, and the better part. Empty when the checker's phrase is not found in
   * the texts.
   */
  englishPhrase: string;
  shownPhrase: string;
  betterPhrase: string;
  /** Where the piece sits: it ends with a question, it is the last checked piece, or elsewhere. */
  position: 'question' | 'last' | 'other';
}

export interface CheckResult {
  checked: number;
  /** Older pieces above the size limit. */
  omitted: number;
  notShown: number;
  /** Entries of Claude's answer that could not be used. */
  dropped: number;
  findings: CheckFinding[];
  ms: number;
  usage?: { input: number; output: number; cacheWrite: number; cacheRead: number };
}

export interface CheckStatus {
  id?: string;
  state: 'none' | 'running' | 'done' | 'failed' | 'cancelled';
  startedAt?: number;
  /** A fixed code (`timeout`, `claude-not-found`, …), never text from Claude. */
  reason?: string;
  result?: CheckResult;
  /** What this job checks: the panel shows this beside the result, not its current choice. */
  source?: { folder: string; at: number; first: string };
  /**
   * `running`: a check runs already; `stopping`: a stopped one still ends; `maintenance`: the stored
   * translations are being cleared, or the translation service restarts.
   */
  refused?: 'running' | 'stopping' | 'maintenance';
}

export interface SaveAnswer {
  /** Saved and the translation service runs with the new settings. */
  ok: boolean;
  /** Written to the settings file (also when the restart then failed). */
  saved?: boolean;
  /** Keys of the panel's texts (`settings.needConsent`, `settings.badJson`) or the core's problem texts. */
  problems: string[];
  state?: PanelState;
}
