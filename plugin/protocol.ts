// What the setup panel and the worker say to each other (`plugin.request` names `sr.*`). Types only:
// the panel imports them with `import type`, so nothing of the worker runs in the panel.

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

export interface PanelState {
  versions: { plugin: string; core: string; relay: string | null };
  core: { kind: 'ready' | 'starting' | 'failed'; version?: string; reason?: string };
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
    install: 'installed' | 'current' | 'no-source' | 'failed' | 'not-windows';
    detail?: string;
    version: string | null;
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
  switches: { paused: boolean; fold: boolean };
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

export interface SaveAnswer {
  /** Saved and the translation service runs with the new settings. */
  ok: boolean;
  /** Written to the settings file (also when the restart then failed). */
  saved?: boolean;
  /** Keys of the panel's texts (`settings.needConsent`, `settings.badJson`) or the core's problem texts. */
  problems: string[];
  state?: PanelState;
}
