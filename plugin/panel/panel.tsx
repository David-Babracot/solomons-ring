// The setup panel (PLAN-plugin.md steps 4 and 5c). A components panel: Orca draws it with its own
// controls. It has no network, no Node and no clipboard, so everything goes through the worker
// (`plugin.request('sr.*')`). Texts come from the worker in Orca's UI language (`plugin/i18n.ts`).
//
// Layout (step 5c, by how often a task comes up): a header with the state in one word; then
// - Status (daily): the switches, and one line per check (name and short state). A check that is
//   not fine turns yellow or red, and what to do appears below the list.
// - Translator (sometimes): language, kind of translator, where it runs, API key; "Save and apply"
//   and "Test" at the end. Only expert settings are folded away.
// - Manage (rarely): Orca's Command setting, what to do when something does not work, stored
//   translations, about the plugin and how to remove it. Each section has its explanation beside
//   its own button; nothing is folded.
// Spacing uses one scale: `md` between sections, `sm` inside them, framed boxes with `md` padding.

import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Checkbox,
  Code,
  Collapsible,
  env,
  Heading,
  IconButton,
  Link,
  Input,
  plugin,
  RadioGroup,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  Textarea,
  update,
  type PanelContext,
} from 'orca';
import type { CheckFinding, DocumentAnswer, PanelState, SaveAnswer, SettingsForm, StringsAnswer, TestAnswer } from '../protocol.ts';
import { CheckFollower, EMPTY_VIEW, type CheckView } from './check-view.ts';
import { orcaLabels } from './orca-labels.ts';
import { PERIODS, tokenRows, type Period } from './token-view.ts';

type Found = { name: string; baseUrl: string; models: string[] };

/** The report form of the repository (`.github/ISSUE_TEMPLATE/bug_report.yml`). */
const REPORT_URL = 'https://github.com/David-Babracot/solomons-ring/issues/new?template=bug_report.yml';
type Tone = 'neutral' | 'success' | 'warning' | 'danger';

const strings = atom<StringsAnswer | null>(null);
const state = atom<PanelState | null>(null);
const failure = atom<string | null>(null);
/** The form as the person edits it; null: show the saved settings. */
const draft = atom<SettingsForm | null>(null);
const consent = atom(false);
const otherLanguage = atom(false);
const busy = atom<string | null>(null);
const notice = atom<{ key: string; text: string; tone: 'success' | 'danger' } | null>(null);
const testResult = atom<TestAnswer | null>(null);
const saveResult = atom<SaveAnswer | null>(null);
const scan = atom<Found[] | null>(null);
const apiKeyInput = atom('');
/** The open tab; null: chosen from the state (Translator while nothing is set up). */
const tab = atom<string | null>(null);
/** The translation check (plugin 0.7.0): the recent replies, the chosen one, the job's state. */
const checkView = atom<CheckView>(EMPTY_VIEW);
/** The period of the section "Tokens". */
const period = atom<Period>('today');
/** The folder that the user chose for a refused document (by its id); none: the one of the document. */
const places = atom<Record<string, string>>({});

const format = (text: string, vars: Record<string, string | number> = {}) =>
  text.replace(/\{(\w+)\}/g, (all, name: string) => (name in vars ? String(vars[name]) : all));

function t(key: string, vars?: Record<string, string | number>): string {
  const s = read(strings)?.strings[key];
  return format(s ?? key, vars);
}

async function ask<T>(name: string, input?: unknown, timeoutMs = 30_000): Promise<T> {
  return (await plugin.request(name, (input ?? null) as never, { timeoutMs })) as T;
}

/**
 * Every new state counts up; a poll that started before an action's answer is dropped, so a late
 * poll never shows an older state (review after step 4).
 */
let generation = 0;

function showState(s: PanelState): void {
  generation++;
  set(state, s);
  // Missing for a moment while Orca replaces an older worker.
  if (s.check) check.sync(s.check);
}

async function refresh(): Promise<void> {
  const mine = ++generation;
  try {
    const s = await ask<PanelState>('sr.state');
    if (mine === generation) showState(s);
    set(failure, null);
  } catch (e) {
    set(failure, (e as Error).message);
  }
}

/**
 * The texts. The worker answers at once (English while the user's translator makes the texts of a
 * new language, with `pending`); the panel then asks again at its next refresh.
 */
async function loadStrings(): Promise<void> {
  try {
    set(strings, await ask<StringsAnswer>('sr.strings', { locale: env.locale }, 30_000));
  } catch (e) {
    set(failure, (e as Error).message);
  }
}

/** Runs one action of a button; the button shows that it works and others wait. */
async function act(name: string, job: () => Promise<void>): Promise<void> {
  if (read(busy)) return;
  set(busy, name);
  try {
    await job();
  } catch (e) {
    set(failure, (e as Error).message);
  } finally {
    set(busy, null);
  }
}

let flashTimer: ReturnType<typeof setTimeout> | undefined;

/** A short notice; an error stays red. A new notice replaces the old one and its timer. */
function flash(key: string, text: string, tone: 'success' | 'danger' = 'success'): void {
  clearTimeout(flashTimer);
  const shown = { key, text, tone };
  set(notice, shown);
  flashTimer = setTimeout(() => update(notice, (n) => (n === shown ? null : n)), tone === 'danger' ? 8000 : 4000);
}

/** The notice of one place (`key`), if any. */
function Notice({ at }: { at: string }) {
  const n = read(notice);
  return n?.key === at ? <Text size="sm" tone={n.tone}>{n.text}</Text> : null;
}

// ---------------------------------------------------------------------------------------------
// The translation check (plugin 0.7.0): a separate Claude run in the worker; the panel follows it
// ---------------------------------------------------------------------------------------------

const check = new CheckFollower({
  ask: (name, input) => ask(name, input),
  get: () => read(checkView),
  set: (v) => set(checkView, v),
  tabOpen: () => read(tab) === 'check',
  openTab: () => set(tab, 'check'),
  refresh: () => void refresh(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
});

async function startCheck(): Promise<void> {
  const refused = await check.start();
  if (refused) flash('check', t(refused === 'running' ? 'tcheck.busy' : `tcheck.${refused}`), 'danger');
}

export function setup(ctx: PanelContext): void {
  let locale = env.locale;
  check.mount(ctx.signal);
  void loadStrings();
  // Also finds a check that runs or ended while the panel was closed (`CheckFollower.sync`).
  void refresh();
  const timer = setInterval(() => {
    if (!read(ctx.visible)) return;
    // Orca's language may change while the panel is open; a translation of the texts may be ready.
    if (env.locale !== locale || read(strings)?.pending) {
      locale = env.locale;
      void loadStrings();
    }
    void refresh();
  }, 5000);
  ctx.signal.addEventListener('abort', () => clearInterval(timer));
}

/** A language's name in Orca's UI language ("日本語" in a Japanese Orca), else the English name. */
function languageName(code: string, english?: string): string {
  try {
    return new Intl.DisplayNames([env.locale], { type: 'language' }).of(code) ?? english ?? code;
  } catch {
    return english ?? code;
  }
}

const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

// ---------------------------------------------------------------------------------------------
// What the state means (shared by the header and the Status tab)
// ---------------------------------------------------------------------------------------------

interface Facts {
  core: Tone;
  translator: Tone;
  relay: Tone;
  seen: Tone;
  relayOk: boolean;
  seenOk: boolean | null;
}

/** A relay that can start chats lies at the path: the one of this version, or an older one. */
const relayKnown = (s: PanelState) => s.relay.install === 'current' || s.relay.install === 'older';
/** It also started: only then the panel shows its path. */
const relayReady = (s: PanelState) => relayKnown(s) && !s.relay.checking;

function factsOf(s: PanelState): Facts {
  const b = s.backend;
  // Only a relay that this repository published (or this PC built) counts.
  const relayOk = relayReady(s);
  // Green only when the last chat surely used this copy; unknown (an older relay) is neutral.
  const seenOk = s.seen.lastChatAt === null ? null : s.seen.isCopy === null ? null : s.seen.isCopy;
  return {
    core: s.core.kind === 'ready' ? 'success' : s.core.kind === 'failed' ? 'danger' : 'neutral',
    // Not set up yet: yellow (a task), not red (an error).
    translator: !b ? 'neutral' : b.notReady === 'unconfigured' ? 'warning' : b.notReady ? 'danger' : b.lastError ? 'danger' : 'success',
    relay: s.relay.install === 'unsupported' || (relayKnown(s) && s.relay.checking) ? 'neutral' : relayOk ? (s.relay.claude?.found !== false ? 'success' : 'danger') : s.relay.install === 'link' || s.relay.install === 'blocked' || s.relay.problem ? 'danger' : 'warning',
    seen: seenOk === null ? (s.seen.lastChatAt === null ? 'warning' : 'neutral') : seenOk ? 'success' : 'warning',
    relayOk,
    seenOk,
  };
}

/** The state in one word for the header, and its tone. */
function headline(s: PanelState): { tone: Tone; key: string } {
  const f = factsOf(s);
  if (s.core.kind === 'failed') return { tone: 'danger', key: 'head.stopped' };
  if (s.core.kind === 'starting') return { tone: 'neutral', key: 'head.starting' };
  if (s.switches.paused) return { tone: 'neutral', key: 'head.paused' };
  if (s.fresh || s.backend?.notReady || s.relay.install === 'missing') return { tone: 'warning', key: 'head.setup' };
  if (f.translator !== 'success' || (f.relay !== 'success' && !s.relay.checking) || s.seen.problem || s.relayUpdatedAt || s.settingsProblems.length > 0) return { tone: 'warning', key: 'head.check' };
  return { tone: 'success', key: 'head.ok' };
}

function Header({ s }: { s: PanelState }) {
  const h = headline(s);
  return (
    <Row gap="sm" align="center">
      <Text weight="semibold">Solomon's Ring</Text>
      <Badge tone={h.tone}>{t(h.key)}</Badge>
    </Row>
  );
}

/** The target language of the saved settings, in Orca's language. */
function targetLanguage(s: PanelState): string {
  return languageName(s.form.language, s.languages.find((l) => l.code === s.form.language.toLowerCase())?.name);
}

// ---------------------------------------------------------------------------------------------
// Pieces used in several places
// ---------------------------------------------------------------------------------------------

/** One check: a coloured dot, the name, and its state in a few words on the right. */
function CheckLine({ tone, name, value }: { tone: Tone; name: string; value: unknown }) {
  return (
    <Row gap="sm" align="center">
      {/* The dot keeps its width. */}
      <Box shrink={false}>
        <Text tone={tone === 'neutral' ? undefined : tone} muted={tone === 'neutral'} size="sm">
          ●
        </Text>
      </Box>
      <Box grow direction="row" justify="between" gap="sm" wrap>
        <Text size="sm">{name}</Text>
        <Text size="sm" muted>
          {value as never}
        </Text>
      </Box>
    </Row>
  );
}

/** Asks for the relay and follows the download each second, until it ends. */
const installRelay = (replace: string | null) =>
  act('relay', async () => {
    let next = await ask<PanelState>('sr.relayInstall', { replace });
    showState(next);
    while (next.relay.working || next.relay.checking) {
      await new Promise((r) => setTimeout(r, 1000));
      next = await ask<PanelState>('sr.state');
      showState(next);
    }
    if (!next.relay.problem && relayReady(next)) flash('relay', t('relay.done', { version: next.relay.version ?? '?' }));
  });

/**
 * The relay when it needs something from the user (plugin 0.10.0): the download, an update, or the
 * replacement of a file that this plugin does not know. Nothing is downloaded without the button.
 */
function RelayCard({ s }: { s: PanelState }) {
  const r = s.relay;
  const labels = orcaLabels(env.locale);
  if (r.install === 'unsupported' && !r.problem) return <Text size="sm" muted>{t('check.relay.unsupported')}</Text>;
  const vars = { version: r.offered ?? '?', installed: r.version ?? '?', size: ((r.size ?? 0) / 1_000_000).toLocaleString(env.locale, { maximumFractionDigits: 1 }), path: r.path };
  const needed = r.install !== 'current' && r.offered !== null && r.install !== 'link';
  if (r.checking && relayKnown(s) && !r.working) return <Spinner label={t('relay.checking')} />;
  if (r.install === 'current' && !r.problem && !r.working) return null;
  const bad = r.problem !== null || r.install === 'link' || r.install === 'blocked';
  const percent = r.working && r.working.total > 0 ? Math.floor((100 * r.working.done) / r.working.total) : 0;
  return (
    <Callout tone={bad ? 'danger' : r.install === 'older' ? 'neutral' : 'warning'} icon={bad ? 'error' : 'info'} title={t('check.relay')}>
      <Stack gap="sm">
        {r.install !== 'current' && r.install !== 'unsupported' ? <Text size="sm">{t(`relay.${r.install}`, vars)}</Text> : null}
        {r.working ? (
          <Spinner label={percent < 100 ? t('relay.downloading', { percent }) : t('relay.installing')} />
        ) : (
          <Stack gap="sm">
            {r.problem ? <Text size="sm" tone="danger">{t(`relay.problem.${r.problem}`)}</Text> : null}
            {needed && !(r.install === 'blocked' && r.version === r.offered) ? <Text size="xs" muted>{t('relay.source', vars)}</Text> : null}
            {needed ? (
              <Row>
                <Button size="sm" variant={r.install === 'missing' ? 'solid' : 'outline'} disabled={read(busy) !== null} onPress={() => void installRelay(r.install === 'unknown' ? r.file : null)}>
                  {t(r.problem || r.install === 'blocked' ? 'relay.retry' : r.install === 'missing' ? 'relay.download' : r.install === 'older' ? 'relay.update' : 'relay.replace')}
                </Button>
              </Row>
            ) : null}
            {/* Also without a known chat: Orca may still name the path after the data folder was deleted. */}
            {!relayReady(s) ? (
              <Text size={r.install === 'missing' && s.seen.lastChatAt === null ? 'xs' : 'sm'} muted={r.install === 'missing' && s.seen.lastChatAt === null}>{t('relay.reset', { settings: labels.settings, agents: labels.agents, claude: labels.claude, command: labels.command, reset: labels.reset })}</Text>
            ) : null}
          </Stack>
        )}
      </Stack>
    </Callout>
  );
}

/** The relay's path with a copy button (for Orca's Command setting); only while a relay lies there. */
function RelayPath({ s }: { s: PanelState }) {
  if (!relayReady(s)) return <Text size="sm" muted>{t('relay.missing.short')}</Text>;
  return (
    <Stack gap="xs">
      <Row gap="xs">
        <Input label={t('check.relay.path')} labelHidden value={s.relay.path} />
        <IconButton
          icon="copy"
          label={t('check.relay.copy')}
          onPress={() =>
            act('copy', async () => {
              const r = await ask<{ ok: boolean; error?: string }>('sr.copy');
              if (r.ok) flash('copy', t('check.copied'));
              else flash('copy', r.error ?? '', 'danger');
            })
          }
        />
      </Row>
      <Notice at="copy" />
    </Stack>
  );
}

/** The three steps for Orca's Command setting, in Orca's own words for its UI language. */
function OrcaSteps() {
  const labels = orcaLabels(env.locale);
  return (
    <Stack gap="xs">
      <Text size="sm">{t('setup.step1', { settings: labels.settings, agents: labels.agents, claude: labels.claude })}</Text>
      <Text size="sm">{t('setup.step2', { command: labels.command })}</Text>
      <Text size="sm">{t('setup.step3')}</Text>
    </Stack>
  );
}

function RestartButton({ variant = 'outline' }: { variant?: 'solid' | 'outline' }) {
  return (
    <Button
      size="sm"
      variant={variant}
      icon="refresh"
      disabled={read(busy) !== null}
      onPress={() =>
        act('restart', async () => {
          const next = await ask<PanelState>('sr.restart', null, 60_000);
          showState(next);
          if (next.core.kind === 'ready' && !next.core.note) flash('restart', t('help.done'));
          else flash('restart', next.core.note ?? t('check.core.failed', { reason: next.core.reason ?? '?' }), 'danger');
        })
      }
    >
      {t('help.restart')}
    </Button>
  );
}

// ---------------------------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------------------------

function StatusTab({ s }: { s: PanelState }) {
  const f = factsOf(s);
  const b = s.backend;
  const claude = s.relay.claude;
  const flip = (change: { paused?: boolean; fold?: boolean; autoDocuments?: boolean }) => act('switch', async () => showState(await ask<PanelState>('sr.switch', change)));
  const stateText = (v: string) => {
    const k = `state.${v}`;
    const out = t(k);
    return out === k ? v : out;
  };
  const notReadyText = (r: string) => {
    const k = `check.translator.notReady.${r}`;
    return t(k) === k ? t('check.translator.notReady.incomplete') : t(k);
  };
  const openTranslator = (
    <Row>
      <Button size="sm" variant="outline" icon="settings" onPress={() => set(tab, 'translator')}>
        {t('check.openTranslator')}
      </Button>
    </Row>
  );

  return (
    <Stack gap="lg">
      <Box border radius="md" padding="md" gap="md">
        <Switch label={t('switch.paused')} checked={s.switches.paused} onChange={(v) => void flip({ paused: v })} />
        <Switch label={t('switch.fold')} checked={s.switches.fold} onChange={(v) => void flip({ fold: v })} />
        <Switch label={t('switch.autoDocuments')} checked={s.switches.autoDocuments} onChange={(v) => void flip({ autoDocuments: v })} />
        <Row>
          <Button size="sm" variant="outline" icon="search" onPress={() => check.open()}>
            {t('tcheck.open')}
          </Button>
        </Row>
      </Box>

      <Stack gap="sm">
        <Heading level={2}>{t('check.list')}</Heading>
        <Box border radius="md" padding="md" gap="md">
          <CheckLine
            tone={f.core}
            name={t('check.core')}
            value={s.core.kind === 'ready' ? t('value.coreOk', { version: s.core.version ?? '?' }) : s.core.kind === 'failed' ? t('value.stopped') : t('check.core.starting')}
          />
          <CheckLine
            tone={f.translator}
            name={t('check.translator')}
            value={
              !b ? '—' : t('value.translator', { type: b.type, language: targetLanguage(s), state: b.notReady ? t('head.setup') : b.lastError ? t('value.error') : stateText(b.state) })
            }
          />
          <CheckLine
            tone={f.relay}
            name={t('check.relay')}
            value={
              s.relay.install === 'unsupported'
                ? t('value.unsupported')
                : !f.relayOk
                  ? t(s.relay.install === 'missing' ? 'value.relayMissing' : relayKnown(s) ? 'relay.checking' : 'value.error')
                  : claude && !claude.found
                    ? t('value.noClaude')
                    : t('value.relayOk', { version: s.relay.version ?? '?', program: claude?.program ? fileName(claude.program) : 'claude' })
            }
          />
          <CheckLine
            tone={f.seen}
            name={t('check.seen')}
            value={s.seen.lastChatAt === null ? t('value.never') : <RelativeTime at={s.seen.lastChatAt} format="long" muted />}
          />
        </Box>
        {b?.remote && b.host ? <Text size="sm" tone="warning">{t('check.translator.remote', { host: b.host })}</Text> : null}
      </Stack>

      {/* What to do, only for the checks that are not fine. */}
      {s.core.kind === 'failed' ? (
        <Callout tone="danger" icon="error" title={t('check.core')}>
          <Stack gap="sm">
            <Text size="sm">{t('check.core.failed', { reason: s.core.reason ?? '?' })}</Text>
            <Row>
              <RestartButton />
            </Row>
            <Notice at="restart" />
          </Stack>
        </Callout>
      ) : null}

      {b?.notReady ? (
        <Callout tone={b.notReady === 'unconfigured' ? 'warning' : 'danger'} icon="settings" title={t('check.translator')}>
          <Stack gap="sm">
            <Text size="sm">{notReadyText(b.notReady)}</Text>
            {openTranslator}
          </Stack>
        </Callout>
      ) : b?.lastError ? (
        <Callout tone="danger" icon="error" title={t('check.translator')}>
          <Stack gap="sm">
            <Text size="sm">{b.lastError}</Text>
            {b.hint ? <Text size="sm">{b.hint}</Text> : null}
            {openTranslator}
          </Stack>
        </Callout>
      ) : b?.hint ? (
        <Callout tone="warning" icon="info" title={t('check.translator')}>
          <Text size="sm">{b.hint}</Text>
        </Callout>
      ) : null}

      <RelayCard s={s} />
      <Notice at="relay" />
      {f.relayOk && claude && !claude.found ? (
        <Callout tone="danger" icon="error" title={t('check.relay')}>
          <Text size="sm">{t('check.relay.noClaude')}</Text>
        </Callout>
      ) : null}

      {s.seen.lastChatAt !== null && s.seen.isCopy === false ? (
        <Callout tone="warning" icon="warning" title={t('check.seen')}>
          <Text size="sm">{t('check.seen.other', { path: s.seen.path ?? '' })}</Text>
        </Callout>
      ) : s.seen.lastChatAt !== null && s.seen.path === null ? (
        <Callout tone="warning" icon="warning" title={t('check.seen')}>
          <Text size="sm">{t('check.seen.old', { version: s.seen.version ?? '?' })}</Text>
        </Callout>
      ) : null}

      {s.seen.problem ? (
        <Callout tone="warning" icon="warning" title={t('problem.title')}>
          <Stack gap="sm">
            <Text size="sm">{t('problem.body', { kind: s.seen.problem.kind, version: s.seen.problem.version })}</Text>
            <Row>
              <Button size="sm" variant="outline" onPress={() => act('problem', async () => showState(await ask<PanelState>('sr.clearProblem')))}>
                {t('problem.dismiss')}
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {s.relayUpdatedAt ? (
        <Callout tone="warning" icon="info" title={t('updated.title')}>
          <Stack gap="sm">
            <Text size="sm">{t('updated.body', { time: new Date(s.relayUpdatedAt).toLocaleString(env.locale, { dateStyle: 'medium', timeStyle: 'short' }) })}</Text>
            <Row>
              <Button size="sm" variant="outline" onPress={() => act('updated', async () => showState(await ask<PanelState>('sr.relayNotice')))}>
                {t('problem.dismiss')}
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {/* First setup: until a chat has run through this copy, the steps for Orca. */}
      {f.relayOk && !f.seenOk ? (
        <Callout tone="accent" icon="settings" title={t('setup.title')}>
          <Stack gap="sm">
            <RelayPath s={s} />
            <OrcaSteps />
          </Stack>
        </Callout>
      ) : null}
    </Stack>
  );
}

// ---------------------------------------------------------------------------------------------
// Translator
// ---------------------------------------------------------------------------------------------

/** The server outside this PC that the form names (host and origin), or null. */
function remoteOf(f: SettingsForm): { host: string; origin: string } | null {
  const url = (f.type === 'openai-compatible' ? f.baseUrl : f.url).trim();
  if (!url) return null;
  try {
    const u = new URL(url);
    const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h) ? null : { host: u.host, origin: u.origin.toLowerCase() };
  } catch {
    return null;
  }
}

function originOfUrl(url: string): string | null {
  try {
    return new URL(url.trim()).origin.toLowerCase();
  } catch {
    return null;
  }
}

/** The PLaMo API with its trial translation model (free until 2027-01-31, input not used for training). */
const PLAMO_API = { baseUrl: 'https://api.platform.preferredai.jp/v1', model: 'plamo-3.0-translate-trial', extraBody: '' };

function TranslatorTab({ s }: { s: PanelState }) {
  const f = read(draft) ?? s.form;
  const edit = (change: Partial<SettingsForm>) => {
    // Consent belongs to one server: a new address needs it again (review after step 4).
    if (change.baseUrl !== undefined || change.url !== undefined || change.type !== undefined) set(consent, false);
    set(draft, { ...f, ...change });
    set(saveResult, null);
  };
  const known = s.languages.some((l) => l.code === f.language.toLowerCase());
  const other = read(otherLanguage) || !known;
  const remote = remoteOf(f);
  // A server that the user already approved needs no new consent.
  const host = remote && !s.approved.includes(remote.origin) ? remote.host : null;
  const keyOrigin = originOfUrl(f.baseUrl);
  const result = read(saveResult);
  const found = read(scan);
  const saving = read(busy) === 'save';
  const testing = read(busy) === 'test';
  const test = read(testResult);
  const problems = (result?.problems ?? []).map((p) => (p.startsWith('settings.') ? t(p) : p));
  const consentBox = host ? (
    <Callout tone="warning" icon="warning">
      <Stack gap="sm">
        <Text size="sm">{t('settings.remote', { host })}</Text>
        <Checkbox label={t('settings.consent')} checked={read(consent)} onChange={(v) => set(consent, v)} />
      </Stack>
    </Callout>
  ) : null;

  return (
    <Stack gap="lg">
      {s.fresh ? <Callout tone="warning" icon="info">{t('settings.fresh')}</Callout> : null}

      <Section title={t('settings.language')} note={t('settings.language.note')}>
        <Select
          label={t('settings.language')}
          labelHidden
          value={other ? '__other' : f.language.toLowerCase()}
          options={[...s.languages.map((l) => ({ value: l.code, label: `${languageName(l.code, l.name)} (${l.code})` })), { value: '__other', label: t('settings.languageOtherOption') }]}
          onChange={(v) => {
            if (v === '__other') set(otherLanguage, true);
            else {
              set(otherLanguage, false);
              edit({ language: v });
            }
          }}
        />
        {other ? <Input label={t('settings.languageOther')} value={f.language} onChange={(v) => edit({ language: v })} /> : null}
      </Section>

      <Section title={t('settings.type')}>
        <RadioGroup
          label={t('settings.type')}
          labelHidden
          value={f.type}
          options={[
            { value: 'openai-compatible', label: t('settings.type.openai'), description: t('settings.type.openai.note') },
            { value: 'llama-server', label: t('settings.type.llama'), description: t('settings.type.llama.note') },
          ]}
          onChange={(v) => edit({ type: v === 'openai-compatible' ? 'openai-compatible' : 'llama-server' })}
        />
      </Section>

      {f.type === 'openai-compatible' ? (
        <>
          <Section title={t('settings.where.openai')}>
            <Row gap="xs" wrap>
              <Button
                size="sm"
                variant="outline"
                icon="search"
                disabled={read(busy) !== null}
                onPress={() =>
                  act('scan', async () => {
                    set(scan, null);
                    set(scan, (await ask<{ servers: Found[] }>('sr.scan')).servers);
                  })
                }
              >
                {read(busy) === 'scan' ? t('settings.scanning') : t('settings.scan')}
              </Button>
              {found && found.length > 0
                ? found.map((srv) => (
                    <Button key={srv.baseUrl} size="sm" variant="ghost" onPress={() => edit({ baseUrl: srv.baseUrl, model: srv.models[0] ?? f.model })}>
                      {t('settings.scan.use', { name: srv.name })}
                    </Button>
                  ))
                : null}
              <Button size="sm" variant="outline" disabled={read(busy) !== null} onPress={() => edit(PLAMO_API)}>
                {t('settings.plamo.use')}
              </Button>
            </Row>
            {f.baseUrl.trim() === PLAMO_API.baseUrl ? <Text size="sm" muted>{t('settings.plamo.note')}</Text> : null}
            {found && found.length === 0 ? <Text size="sm" muted>{t('settings.scan.none')}</Text> : null}
            <Input label={t('settings.baseUrl')} value={f.baseUrl} placeholder="http://127.0.0.1:11434/v1" onChange={(v) => edit({ baseUrl: v })} />
            <Text size="xs" muted>{t('settings.baseUrl.examples')}</Text>
            {(() => {
              const models = found?.find((srv) => srv.baseUrl === f.baseUrl.trim())?.models ?? [];
              return models.length > 0 ? (
                <Select
                  label={t('settings.models')}
                  value={models.includes(f.model) ? f.model : undefined}
                  placeholder={t('settings.model')}
                  options={models.map((m) => ({ value: m, label: m }))}
                  onChange={(v) => edit({ model: v })}
                />
              ) : null;
            })()}
            <Input label={t('settings.model')} value={f.model} onChange={(v) => edit({ model: v })} />
            {consentBox}
          </Section>

          <Section title={t('settings.apiKey')}>
            <Text size="sm" muted>
              {s.apiKey.protection === 'unavailable'
                ? t('settings.apiKey.unavailable')
                : s.apiKey.set
                  ? s.apiKey.origin
                    ? t('settings.apiKey.setFor', { origin: s.apiKey.origin })
                    : t('settings.apiKey.unbound')
                  : t('settings.apiKey.none')}
            </Text>
            {s.apiKey.protection !== 'unavailable' ? (
              <Row gap="xs" wrap>
                <Input label={t('settings.apiKey')} labelHidden type="password" value={read(apiKeyInput)} onChange={(v) => set(apiKeyInput, v)} />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!read(apiKeyInput).trim() || !keyOrigin || read(busy) !== null}
                  onPress={() =>
                    act('key', async () => {
                      try {
                        // The key belongs to the server in the address field.
                        showState(await ask<PanelState>('sr.apiKey', { key: read(apiKeyInput), baseUrl: f.baseUrl }, 60_000));
                      } finally {
                        set(apiKeyInput, '');
                      }
                    })
                  }
                >
                  {t('settings.apiKey.save')}
                </Button>
                {s.apiKey.set ? (
                  <Button size="sm" variant="ghost" tone="danger" disabled={read(busy) !== null} onPress={() => act('key', async () => showState(await ask<PanelState>('sr.apiKey', { key: '' }, 60_000)))}>
                    {t('settings.apiKey.remove')}
                  </Button>
                ) : null}
              </Row>
            ) : null}
          </Section>

          <Collapsible title={t('settings.advanced')} description={t('settings.advanced.openai')}>
            <Stack gap="sm">
              <Text size="sm" muted>
                {t('settings.extraBody.hint')} <Code>{'{"reasoning_effort": "none"}'}</Code>
              </Text>
              <Textarea label={t('settings.extraBody')} rows={3} value={f.extraBody} onChange={(v) => edit({ extraBody: v })} />
            </Stack>
          </Collapsible>
        </>
      ) : (
        <>
          <Section title={t('settings.where.llama')}>
            <Input label={t('settings.server')} value={f.server} placeholder="C:\llama.cpp\llama-server.exe" onChange={(v) => edit({ server: v })} />
            <Input label={t('settings.modelFile')} value={f.modelFile} onChange={(v) => edit({ modelFile: v })} />
            {consentBox}
          </Section>
          <Collapsible title={t('settings.advanced')} description={t('settings.advanced.llama')}>
            <Stack gap="sm">
              <Input label={t('settings.draftModel')} value={f.draftModel} onChange={(v) => edit({ draftModel: v })} />
              <Input label={t('settings.url')} value={f.url} placeholder="http://127.0.0.1:8080" onChange={(v) => edit({ url: v })} />
            </Stack>
          </Collapsible>
        </>
      )}

      <Separator />

      <Stack gap="sm">
        <Row gap="xs" wrap>
          <Button
            variant="solid"
            icon="check"
            disabled={read(busy) !== null}
            onPress={() =>
              act('save', async () => {
                set(saveResult, null);
                const sent = JSON.stringify(f);
                const r = await ask<SaveAnswer>('sr.save', { form: f, consent: read(consent) }, 120_000);
                set(saveResult, r);
                if (r.state) showState(r.state);
                if (r.saved) {
                  // Edits made while the save ran stay (review after step 4).
                  if (JSON.stringify(read(draft) ?? f) === sent) {
                    set(draft, null);
                    set(otherLanguage, false);
                  }
                  set(testResult, null);
                }
              })
            }
          >
            {saving ? t('settings.saving') : t('settings.save')}
          </Button>
          <Button
            variant="outline"
            icon="play"
            disabled={s.core.kind !== 'ready' || Boolean(s.backend?.notReady) || read(busy) !== null}
            onPress={() =>
              act('test', async () => {
                set(testResult, null);
                set(testResult, await ask<TestAnswer>('sr.test', null, 120_000));
              })
            }
          >
            {testing ? t('check.translator.testing') : t('check.translator.test')}
          </Button>
          {saving || testing ? <Spinner label={saving ? t('settings.saving') : t('check.translator.testing')} labelHidden /> : null}
        </Row>
        {read(draft) ? <Text size="sm" tone="warning">{t('settings.unsaved')}</Text> : null}
        {result && result.ok ? <Text size="sm" tone="success">{t('settings.saved')}</Text> : null}
        {result && !result.ok ? (
          <Callout tone="danger" icon="error" title={result.saved ? t('settings.savedNotRunning') : t('settings.notSaved')}>
            <Stack gap="xs">
              {problems.map((p, i) => (
                <Text key={String(i)} size="sm">{p}</Text>
              ))}
            </Stack>
          </Callout>
        ) : null}
        {test ? (
          test.ok ? (
            <Text size="sm" tone="success">{t('check.translator.ok', { ms: test.ms ?? 0, text: test.text ?? '' })}</Text>
          ) : test.error ? (
            <Text size="sm" tone="danger">{t('check.translator.fail', { error: test.error })}</Text>
          ) : (
            <Text size="sm" tone="danger">{t('check.translator.notTranslated', { status: test.status ?? '?' })}</Text>
          )
        ) : null}
        {s.settingsProblems.length > 0 && !result ? (
          <Callout tone="warning" icon="warning" title={t('tip.problems', { count: s.settingsProblems.length })}>
            <Stack gap="xs">
              {s.settingsProblems.map((p, i) => (
                <Text key={String(i)} size="sm">{p}</Text>
              ))}
            </Stack>
          </Callout>
        ) : null}
        <Text size="xs" muted>{t('settings.file', { file: s.settingsFile })}</Text>
      </Stack>
    </Stack>
  );
}

// ---------------------------------------------------------------------------------------------
// Manage
// ---------------------------------------------------------------------------------------------

/**
 * One section: a heading (level 2: level 3 is drawn smaller than the text and in capitals), then
 * its note and its controls, indented under the heading.
 */
function Section({ title, note, children }: { title: string; note?: string; children?: unknown }) {
  return (
    <Stack gap="sm">
      <Heading level={2}>{title}</Heading>
      <Box paddingX="md" gap="md">
        {note ? <Text size="sm" muted>{note}</Text> : null}
        {children as never}
      </Box>
    </Stack>
  );
}

/** Tokens by purpose (core 0.20.0). No prices: they depend on the plan. */
function TokenSection({ s }: { s: PanelState }) {
  const p = read(period);
  const n = (v: number) => v.toLocaleString(env.locale);
  const view = s.tokens ? tokenRows(s.tokens, p) : null;
  return (
    <Section title={t('tokens.title')} note={t('tokens.note')}>
      <Select label={t('tokens.period')} labelHidden value={p} options={PERIODS.map((v) => ({ value: v, label: t(`tokens.period.${v}`) }))} onChange={(v) => set(period, v as Period)} />
      {!view ? (
        <Text size="sm" muted>{t('tokens.unavailable')}</Text>
      ) : view.rows.length === 0 ? (
        <Text size="sm" muted>{t('tokens.none')}</Text>
      ) : (
        <Stack gap="sm">
          {view.rows.map((r) => (
            <Stack key={`${r.purpose}-${r.claude}`} gap="xs">
              <Text size="sm">{t(r.claude ? 'tokens.purpose.claude' : `tokens.purpose.${r.purpose}`)}</Text>
              <Text size="sm" muted>
                {t('tokens.line', { input: n(r.in_tokens), output: n(r.out_tokens), calls: n(r.calls) })}
                {r.cache_read + r.cache_write > 0 ? ` ${t('tokens.cache', { read: n(r.cache_read), write: n(r.cache_write) })}` : ''}
              </Text>
            </Stack>
          ))}
          <Text size="sm">{t('tokens.total', { input: n(view.total.input), output: n(view.total.output), calls: n(view.total.calls) })}</Text>
          {view.uncounted > 0 ? <Text size="xs" muted>{t('tokens.uncounted', { calls: n(view.uncounted) })}</Text> : null}
        </Stack>
      )}
      {view && view.rateLimited > 0 ? <Text size="xs" muted>{t('tokens.rateLimited', { count: n(view.rateLimited) })}</Text> : null}
    </Section>
  );
}

interface DocumentInput {
  cancel?: string;
  allow?: string;
  /** With `allow`: the folder of the document or one above it. */
  folder?: string;
  remove?: string;
}

/** A refused document: what the user allows is named with its full path above the button. */
function BlockedDocument({ b, button }: { b: NonNullable<PanelState['documents']>['blocked'][number]; button: (label: string, input: DocumentInput) => unknown }) {
  const chosen = read(places)[b.id];
  // The list may have changed since the choice.
  const place = b.choices.includes(chosen) ? chosen : (b.choices[0] ?? b.folder);
  return (
    <Stack gap="xs">
      <Text size="sm">{t('docs.blocked', { name: b.name })}</Text>
      <Text size="xs" muted>{b.folder}</Text>
      {b.scope === 'folder' && b.choices.length > 1 ? (
        <Select
          label={t('docs.place')}
          value={place}
          // Only the names: in a narrow panel, the full paths would all look the same.
          options={b.choices.map((p) => ({ value: p, label: fileName(p) || p }))}
          onChange={(v) => update(places, (all) => ({ ...all, [b.id]: v }))}
        />
      ) : null}
      {b.scope === 'folder' ? <Text size="sm">{t('docs.place.note', { path: place })}</Text> : null}
      {button(t(b.scope === 'folder' ? 'docs.allow.folder' : 'docs.allow.file'), { allow: b.id, ...(b.scope === 'folder' && b.choices.length > 0 ? { folder: place } : {}) }) as never}
    </Stack>
  );
}

/** The document tool (core 0.21.0): runs to stop, refused documents to allow, permissions to take back. */
function DocumentSection({ s }: { s: PanelState }) {
  const d = s.documents;
  const send = (input: DocumentInput) =>
    act('documents', async () => {
      const r = await ask<DocumentAnswer>('sr.documents', input);
      showState(r.state);
      if (r.problem) flash('documents', t(`docs.problem.${r.problem}`), 'danger');
    });
  const button = (label: string, input: DocumentInput) => (
    <Row>
      <Button size="sm" variant="outline" disabled={read(busy) !== null} onPress={() => void send(input)}>
        {label}
      </Button>
    </Row>
  );
  return (
    <Section title={t('docs.title')} note={t('docs.note')}>
      {!d ? (
        <Text size="sm" muted>{t('docs.unavailable')}</Text>
      ) : (
        <Stack gap="sm">
          {d.wrongPort !== null ? <Text size="sm" tone="warning">{t('docs.wrongPort', { port: d.wrongPort })}</Text> : null}
          {d.unsaved ? <Text size="sm" tone="warning">{t('docs.problem.not-saved')}</Text> : null}
          {d.running.length === 0 ? <Text size="sm" muted>{t('docs.none')}</Text> : null}
          {d.running.map((r) => (
            <Stack key={r.id} gap="xs">
              <Text size="sm">{r.name}</Text>
              <Text size="xs" muted>{r.running ? t('docs.running', { done: r.done, total: r.total }) : t('docs.waiting')}</Text>
              {button(t('docs.cancel'), { cancel: r.id })}
            </Stack>
          ))}
          {d.blocked.length === 0 ? <Text size="sm" muted>{t('docs.howTo')}</Text> : null}
          {d.blocked.map((b) => (
            <BlockedDocument key={b.id} b={b} button={button} />
          ))}
          {d.approved.map((p) => (
            <Stack key={p} gap="xs">
              <Text size="xs" muted>{t('docs.approved', { path: p })}</Text>
              {button(t('docs.remove'), { remove: p })}
            </Stack>
          ))}
        </Stack>
      )}
      <Notice at="documents" />
    </Section>
  );
}

function ManageTab({ s }: { s: PanelState }) {
  const labels = orcaLabels(env.locale);
  const st = read(strings);
  return (
    <Stack gap="lg">
      <Section title={t('manage.orca')} note={t('manage.orca.note')}>
        <RelayPath s={s} />
        <OrcaSteps />
        <Text size="sm" muted>{t('setup.undo', { reset: labels.reset })}</Text>
        <Text size="sm" muted>{t('setup.terminal')}</Text>
      </Section>

      <Separator />

      <Section title={t('manage.trouble')} note={t('manage.trouble.note')}>
        <Row gap="xs" wrap>
          <RestartButton />
          <Button
            size="sm"
            variant="outline"
            icon="copy"
            disabled={read(busy) !== null}
            onPress={() =>
              act('diag', async () => {
                const r = await ask<{ ok: boolean; error?: string }>('sr.diagnostics');
                if (r.ok) flash('restart', t('help.diagnostics.done'));
                else flash('restart', r.error ?? '', 'danger');
              })
            }
          >
            {t('help.diagnostics')}
          </Button>
        </Row>
        <Notice at="restart" />
        <Text size="sm">
          <Link href={REPORT_URL}>{t('manage.report')}</Link>
        </Text>
      </Section>

      <Separator />

      <DocumentSection s={s} />

      <Separator />

      <TokenSection s={s} />

      <Separator />

      <Section title={t('manage.cache')} note={t('manage.cache.note')}>
        <Row>
          <Button
            size="sm"
            variant="outline"
            tone="danger"
            icon="delete"
            disabled={read(busy) !== null}
            onPress={() =>
              act('clear', async () => {
                const r = await ask<{ ok: boolean }>('sr.clearCache');
                // The cleared texts leave the check tab at once, also when the next request fails.
                check.drop();
                if (r.ok) flash('clear', t('help.done'));
                else flash('clear', t('help.failed'), 'danger');
                await refresh();
              })
            }
          >
            {t('help.clearCache')}
          </Button>
        </Row>
        <Notice at="clear" />
      </Section>

      <Separator />

      <Section title={t('help.about')}>
        <Text size="sm" muted>{t('setup.scope')}</Text>
        <Text size="sm" muted>{t('setup.remove', { reset: labels.reset })}</Text>
        <Text size="xs" muted>{t('help.versions', { plugin: s.versions.plugin, core: s.versions.core, relay: s.versions.relay ?? '-' })}</Text>
        {st && (st.source === 'translated' || (st.source === 'user' && !['en', 'ja'].includes(env.locale.slice(0, 2).toLowerCase()))) ? (
          <Text size="xs" muted>{t('panel.translatedStrings', { file: st.userFile })}</Text>
        ) : null}
      </Section>
    </Stack>
  );
}

// ---------------------------------------------------------------------------------------------
// Check
// ---------------------------------------------------------------------------------------------

/** The text of a fixed reason code of a failed check. */
function reasonText(code: string | undefined): string {
  const k = `tcheck.reason.${code ?? 'unknown'}`;
  return t(k) === k ? t('tcheck.reason.unknown', { code: code ?? '?' }) : t(k);
}

function FindingCard({ f }: { f: CheckFinding }) {
  return (
    <Box border radius="md" padding="md" gap="sm">
      <Badge tone={f.problem === 'meaning' ? 'danger' : 'warning'}>{t(f.problem === 'meaning' ? 'tcheck.problem.meaning' : 'tcheck.problem.unclear')}</Badge>
      {/* The short form first (UX review: what changed, at a glance), then the explanation. */}
      {f.shownPhrase && f.betterPhrase ? (
        <Stack gap="xs">
          <Text size="sm" weight="medium">{t('tcheck.short', { shown: f.shownPhrase, better: f.betterPhrase })}</Text>
          {f.englishPhrase ? <Text size="xs" muted>{t('tcheck.shortEnglish', { english: f.englishPhrase })}</Text> : null}
        </Stack>
      ) : null}
      <Stack gap="xs">
        <Text size="sm">{f.explanation}</Text>
        {f.explanationTranslated ? null : <Text size="xs" muted>{t('tcheck.explanationEnglish')}</Text>}
      </Stack>
      <Stack gap="xs">
        <Text size="xs" muted>{t('tcheck.proposed')}</Text>
        <Text size="sm">{f.proposed}</Text>
        {f.warning ? <Text size="xs" tone="warning">{t('tcheck.warning')}</Text> : null}
      </Stack>
      <Collapsible title={t('tcheck.details')}>
        <Stack gap="sm">
          <Stack gap="xs">
            <Text size="xs" muted>{t('tcheck.english')}</Text>
            <Text size="sm">{f.english}</Text>
          </Stack>
          <Stack gap="xs">
            <Text size="xs" muted>{t('tcheck.shown')}</Text>
            <Text size="sm">{f.shown}</Text>
          </Stack>
        </Stack>
      </Collapsible>
    </Box>
  );
}

function CheckTab() {
  const { groups, groupsError, choice, status } = read(checkView);
  const running = status.state === 'running';
  const chosen = groups?.find((g) => g.key === choice);
  const r = status.result;
  const src = status.source;
  const timeOf = (at: number) => new Date(at).toLocaleTimeString(env.locale, { hour: '2-digit', minute: '2-digit' });
  return (
    <Stack gap="lg">
      <Section title={t('tcheck.title')} note={t('tcheck.note')}>
        <Row gap="xs">
          <Button size="sm" variant="outline" icon="refresh" disabled={running} onPress={() => void check.load()}>
            {t('tcheck.reload')}
          </Button>
        </Row>
        {groupsError ? <Text size="sm" tone="danger">{groupsError === 'no-core' ? reasonText('no-core') : t('tcheck.groupsFailed', { error: groupsError })}</Text> : null}
        {groups === null ? (
          <Text size="sm" muted>{t('tcheck.loading')}</Text>
        ) : groups.length === 0 ? (
          groupsError ? null : <Text size="sm" muted>{t('tcheck.none')}</Text>
        ) : (
          <RadioGroup
            label={t('tcheck.choose')}
            labelHidden
            value={choice ?? undefined}
            options={groups.map((g) => ({
              value: g.key,
              label: g.first,
              description: t('tcheck.groupLine', { folder: g.folder || '-', time: timeOf(g.at), pieces: g.shown }),
            }))}
            onChange={(v) => check.choose(v)}
          />
        )}
        <Text size="xs" muted>{t('tcheck.sends')}</Text>
        <Row gap="xs">
          <Button size="sm" variant="solid" icon="play" disabled={running || !chosen} onPress={() => void startCheck().catch((e: Error) => set(failure, e.message))}>
            {t('tcheck.start')}
          </Button>
          {running ? (
            <Button size="sm" variant="outline" onPress={() => void check.cancel().catch((e: Error) => set(failure, e.message))}>
              {t('tcheck.cancel')}
            </Button>
          ) : null}
        </Row>
      </Section>

      <Notice at="check" />
      {running ? <Spinner label={t('tcheck.running')} /> : null}
      {/* The reply of this job: the choice above may already be another one. */}
      {src && status.state !== 'cancelled' ? (
        <Stack gap="xs">
          <Text size="xs" muted>{t('tcheck.source', { folder: src.folder || '-', time: timeOf(src.at) })}</Text>
          <Text size="sm">{src.first}</Text>
        </Stack>
      ) : null}
      {status.state === 'failed' ? (
        <Callout tone="danger" icon="error" title={t('tcheck.failed')}>
          <Text size="sm">{reasonText(status.reason)}</Text>
        </Callout>
      ) : null}
      {status.state === 'cancelled' ? <Text size="sm" muted>{t('tcheck.cancelled')}</Text> : null}
      {status.state === 'done' && r ? (
        <Stack gap="md">
          {/* No green "safe" mark: a check compares wording only (UX review). */}
          <Callout tone={r.findings.length ? 'warning' : 'neutral'} icon={r.findings.length ? 'warning' : 'info'}>
            <Stack gap="xs">
              <Text size="sm">{r.findings.length ? t('tcheck.found', { count: r.findings.length, checked: r.checked }) : t('tcheck.clean', { checked: r.checked })}</Text>
              <Text size="xs" muted>{t('tcheck.scope')}</Text>
            </Stack>
          </Callout>
          {r.omitted || r.notShown ? <Text size="xs" muted>{t('tcheck.partial', { omitted: r.omitted, notShown: r.notShown })}</Text> : null}
          {r.dropped ? <Text size="xs" tone="warning">{t('tcheck.dropped', { count: r.dropped })}</Text> : null}
          {r.findings.map((f) => (
            <FindingCard key={f.piece} f={f} />
          ))}
        </Stack>
      ) : null}
    </Stack>
  );
}

// ---------------------------------------------------------------------------------------------
// The panel
// ---------------------------------------------------------------------------------------------

export default function Panel() {
  const st = read(strings);
  const s = read(state);
  const err = read(failure);
  if (!st || !s) {
    return (
      <Stack gap="sm">
        {err ? <Callout tone="danger">{format(st?.strings['panel.noWorker'] ?? 'The plugin does not answer: {error}', { error: err })}</Callout> : <Spinner label={st?.strings['panel.loading'] ?? 'Loading …'} />}
      </Stack>
    );
  }
  // Nothing set up yet: the Translator tab first.
  const current = read(tab) ?? (s.fresh || s.backend?.notReady === 'unconfigured' ? 'translator' : 'status');
  return (
    <Stack gap="lg">
      <Header s={s} />
      {err ? <Callout tone="danger">{t('panel.noWorker', { error: err })}</Callout> : null}
      <Tabs
        label="Solomon's Ring"
        value={current}
        onChange={(v) => {
          set(tab, v);
          // The list loads each time the tab opens (UX review: one step less); the choice stays.
          if (v === 'check') void check.load();
        }}
      >
        <Tab value="status" label={t('tab.status')}>
          <StatusTab s={s} />
        </Tab>
        <Tab value="check" label={t('tab.check')}>
          <CheckTab />
        </Tab>
        <Tab value="translator" label={t('tab.translator')}>
          <TranslatorTab s={s} />
        </Tab>
        <Tab value="manage" label={t('tab.manage')}>
          <ManageTab s={s} />
        </Tab>
      </Tabs>
    </Stack>
  );
}
