// The setup panel (PLAN-plugin.md step 4): four checks, the path for Orca's Command setting with a
// copy button, the steps in Orca's own words for its UI language, the switches, the translator
// settings and help. A components panel: Orca draws it with its own controls. It has no network,
// no Node and no clipboard, so everything goes through the worker (`plugin.request('sr.*')`).
// Texts come from the worker in Orca's UI language (`plugin/i18n.ts`).

import {
  atom,
  Badge,
  Button,
  Callout,
  Checkbox,
  Code,
  Collapsible,
  env,
  Heading,
  IconButton,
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
  Text,
  Textarea,
  update,
  type PanelContext,
} from 'orca';
import type { PanelState, SaveAnswer, SettingsForm, StringsAnswer, TestAnswer } from '../protocol.ts';
import { orcaLabels } from './orca-labels.ts';

type Found = { name: string; baseUrl: string; models: string[] };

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
}

async function refresh(): Promise<void> {
  const mine = ++generation;
  try {
    const s = await ask<PanelState>('sr.state');
    if (mine === generation) set(state, s);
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

export function setup(ctx: PanelContext): void {
  let locale = env.locale;
  void loadStrings();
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

const badge = (ok: boolean | null, label: string) => <Badge tone={ok === null ? 'neutral' : ok ? 'success' : 'danger'}>{label}</Badge>;

function Checks({ s }: { s: PanelState }) {
  const coreOk = s.core.kind === 'ready';
  const b = s.backend;
  const stateText = (v: string) => {
    const k = `state.${v}`;
    const out = t(k);
    return out === k ? v : out;
  };
  // The copy counts only when it also answered with its version (review after step 4).
  const relayOk = (s.relay.install === 'installed' || s.relay.install === 'current') && s.relay.version !== null;
  // Green only when the last chat surely used this copy; unknown (an older relay) is neutral.
  const seenOk = s.seen.lastChatAt === null ? null : s.seen.isCopy === null ? null : s.seen.isCopy;
  const claude = s.relay.claude;
  const test = read(testResult);
  const labels = orcaLabels(env.locale);
  return (
    <Stack gap="sm">
      <Heading level={2}>{t('check.title')}</Heading>

      <Row gap="xs">
        {badge(coreOk, '1')}
        <Text weight="medium">{t('check.core')}</Text>
      </Row>
      <Text size="sm">
        {s.core.kind === 'ready'
          ? t('check.core.ok', { version: s.core.version ?? '?' })
          : s.core.kind === 'failed'
            ? t('check.core.failed', { reason: s.core.reason ?? '?' })
            : t('check.core.starting')}
      </Text>

      <Row gap="xs">
        {/* Not set up: neutral, not green (review after step 4). */}
        {badge(b && !b.notReady ? !b.lastError : b?.notReady && b.notReady !== 'unconfigured' ? false : null, '2')}
        <Text weight="medium">{t('check.translator')}</Text>
      </Row>
      {b?.notReady ? (
        <Text size="sm" tone="warning">{t(`check.translator.notReady.${b.notReady}`) === `check.translator.notReady.${b.notReady}` ? t('check.translator.notReady.incomplete') : t(`check.translator.notReady.${b.notReady}`)}</Text>
      ) : b ? (
        <Text size="sm">{t('check.translator.state', { type: b.type, state: stateText(b.state) })}</Text>
      ) : null}
      {b?.remote && b.host ? <Text size="sm" tone="warning">{t('check.translator.remote', { host: b.host })}</Text> : null}
      {b?.lastError && !b.notReady ? <Text size="sm" tone="danger">{b.lastError}</Text> : null}
      {b?.hint ? <Text size="sm" tone="warning">{b.hint}</Text> : null}
      <Row gap="xs" wrap>
        <Button
          size="sm"
          variant="outline"
          icon="play"
          disabled={!coreOk || Boolean(b?.notReady) || read(busy) !== null}
          onPress={() =>
            act('test', async () => {
              set(testResult, null);
              set(testResult, await ask<TestAnswer>('sr.test', null, 120_000));
            })
          }
        >
          {read(busy) === 'test' ? t('check.translator.testing') : t('check.translator.test')}
        </Button>
        {read(busy) === 'test' ? <Spinner label={t('check.translator.testing')} labelHidden /> : null}
      </Row>
      {test ? (
        test.ok ? (
          <Text size="sm" tone="success">{t('check.translator.ok', { ms: test.ms ?? 0, text: test.text ?? '' })}</Text>
        ) : test.error ? (
          <Text size="sm" tone="danger">{t('check.translator.fail', { error: test.error })}</Text>
        ) : (
          <Text size="sm" tone="danger">{t('check.translator.notTranslated', { status: test.status ?? '?' })}</Text>
        )
      ) : null}

      <Row gap="xs">
        {badge(s.relay.install === 'not-windows' ? null : relayOk, '3')}
        <Text weight="medium">{t('check.relay')}</Text>
      </Row>
      <Text size="sm">
        {s.relay.install === 'not-windows'
          ? t('check.relay.notWindows')
          : relayOk
            ? t('check.relay.ok', { version: s.relay.version ?? '?' })
            : s.relay.install === 'no-source'
              ? t('check.relay.missing', { detail: s.relay.detail ?? '' })
              : t('check.relay.failed', { detail: s.relay.detail ?? '' })}
      </Text>
      {relayOk ? (
        <Row gap="xs">
          <Input label={t('check.relay.path')} value={s.relay.path} />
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
      ) : null}
      {read(notice)?.key === 'copy' ? <Text size="sm" tone={read(notice)?.tone}>{read(notice)?.text}</Text> : null}
      {relayOk && claude ? (
        claude.found ? (
          <Text size="sm" muted>{t('check.relay.claude', { program: claude.program ?? '?' })}</Text>
        ) : (
          <Text size="sm" tone="danger">{t('check.relay.noClaude')}</Text>
        )
      ) : null}

      <Row gap="xs">
        {badge(seenOk, '4')}
        <Text weight="medium">{t('check.seen')}</Text>
      </Row>
      {s.seen.lastChatAt !== null && s.seen.isCopy === false ? (
        <Text size="sm" tone="warning">{t('check.seen.other', { path: s.seen.path ?? '' })}</Text>
      ) : s.seen.lastChatAt !== null && s.seen.path === null ? (
        <Text size="sm" tone="warning">{t('check.seen.old', { version: s.seen.version ?? '?' })}</Text>
      ) : s.seen.lastChatAt !== null ? (
        <Text size="sm">
          {t('check.seen.ok', { version: s.seen.version ?? '?' })} <RelativeTime at={s.seen.lastChatAt} format="long" />
        </Text>
      ) : (
        <Text size="sm">{t('check.seen.never')}</Text>
      )}

      {s.seen.problem ? (
        <Callout tone="warning" title={t('problem.title')} icon="warning">
          <Stack gap="xs">
            <Text size="sm">{t('problem.body', { kind: s.seen.problem.kind, version: s.seen.problem.version })}</Text>
            <Row>
              <Button size="sm" variant="outline" onPress={() => act('problem', async () => showState(await ask<PanelState>('sr.clearProblem')))}>
                {t('problem.dismiss')}
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {relayOk && !seenOk ? (
        <Callout tone="accent" title={t('setup.title')} icon="settings">
          <Stack gap="xs">
            <Text size="sm">{t('setup.step1', { settings: labels.settings, agents: labels.agents, claude: labels.claude })}</Text>
            <Text size="sm">{t('setup.step2', { command: labels.command })}</Text>
            <Text size="sm">{t('setup.step3')}</Text>
            <Text size="sm" muted>{t('setup.undo', { reset: labels.reset })}</Text>
            <Text size="sm" muted>{t('setup.terminal')}</Text>
          </Stack>
        </Callout>
      ) : null}
      {/* Always visible (review after step 4): what the plugin covers, and how to remove it safely. */}
      <Text size="sm" muted>{t('setup.scope')}</Text>
      <Text size="sm" muted>{t('setup.remove', { reset: labels.reset })}</Text>
    </Stack>
  );
}

function Switches({ s }: { s: PanelState }) {
  const flip = (change: { paused?: boolean; fold?: boolean }) => act('switch', async () => showState(await ask<PanelState>('sr.switch', change)));
  return (
    <Stack gap="sm">
      <Heading level={2}>{t('switch.title')}</Heading>
      <Switch label={t('switch.paused')} checked={s.switches.paused} onChange={(v) => void flip({ paused: v })} />
      <Switch label={t('switch.fold')} checked={s.switches.fold} onChange={(v) => void flip({ fold: v })} />
    </Stack>
  );
}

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

function SettingsSection({ s }: { s: PanelState }) {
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
  const problems = (result?.problems ?? []).map((p) => (p.startsWith('settings.') ? t(p) : p));
  return (
    <Collapsible
      title={t('settings.title')}
      defaultOpen={s.fresh || s.backend === null || Boolean(s.backend.notReady) || Boolean(s.backend.lastError) || s.settingsProblems.length > 0}
    >
      {s.fresh ? <Text size="sm" tone="warning">{t('settings.fresh')}</Text> : null}
      <Stack gap="sm">
        <Select
          label={t('settings.language')}
          value={other ? '__other' : f.language.toLowerCase()}
          options={[...s.languages.map((l) => ({ value: l.code, label: `${l.name} (${l.code})` })), { value: '__other', label: t('settings.languageOtherOption') }]}
          onChange={(v) => {
            if (v === '__other') set(otherLanguage, true);
            else {
              set(otherLanguage, false);
              edit({ language: v });
            }
          }}
        />
        {other ? <Input label={t('settings.languageOther')} value={f.language} onChange={(v) => edit({ language: v })} /> : null}

        <RadioGroup
          label={t('settings.type')}
          value={f.type}
          options={[
            { value: 'openai-compatible', label: t('settings.type.openai') },
            { value: 'llama-server', label: t('settings.type.llama') },
          ]}
          onChange={(v) => edit({ type: v === 'openai-compatible' ? 'openai-compatible' : 'llama-server' })}
        />

        {f.type === 'openai-compatible' ? (
          <Stack gap="sm">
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
            </Row>
            {found && found.length === 0 ? <Text size="sm" muted>{t('settings.scan.none')}</Text> : null}
            {found && found.length > 0 ? (
              <Row gap="xs" wrap>
                {found.map((srv) => (
                  <Button key={srv.baseUrl} size="sm" variant="ghost" onPress={() => edit({ baseUrl: srv.baseUrl, model: srv.models[0] ?? f.model })}>
                    {t('settings.scan.use', { name: srv.name })}
                  </Button>
                ))}
              </Row>
            ) : null}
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
            {host ? (
              <Callout tone="warning" icon="warning">
                <Stack gap="xs">
                  <Text size="sm">{t('settings.remote', { host })}</Text>
                  <Checkbox label={t('settings.consent')} checked={read(consent)} onChange={(v) => set(consent, v)} />
                </Stack>
              </Callout>
            ) : null}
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
                <Input label={t('settings.apiKey')} type="password" value={read(apiKeyInput)} onChange={(v) => set(apiKeyInput, v)} />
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
            <Collapsible title={t('settings.advanced')}>
              <Stack gap="xs">
                <Text size="sm" muted>
                  {t('settings.extraBody.hint')} <Code>{'{"reasoning_effort": "none"}'}</Code>
                </Text>
                <Textarea label={t('settings.extraBody')} rows={3} value={f.extraBody} onChange={(v) => edit({ extraBody: v })} />
              </Stack>
            </Collapsible>
          </Stack>
        ) : (
          <Stack gap="sm">
            <Input label={t('settings.server')} value={f.server} placeholder="C:\llama.cpp\llama-server.exe" onChange={(v) => edit({ server: v })} />
            <Input label={t('settings.modelFile')} value={f.modelFile} onChange={(v) => edit({ modelFile: v })} />
            <Collapsible title={t('settings.advanced')}>
              <Stack gap="xs">
                <Input label={t('settings.draftModel')} value={f.draftModel} onChange={(v) => edit({ draftModel: v })} />
                <Input label={t('settings.url')} value={f.url} placeholder="http://127.0.0.1:8080" onChange={(v) => edit({ url: v })} />
              </Stack>
            </Collapsible>
            {host ? (
              <Callout tone="warning" icon="warning">
                <Stack gap="xs">
                  <Text size="sm">{t('settings.remote', { host })}</Text>
                  <Checkbox label={t('settings.consent')} checked={read(consent)} onChange={(v) => set(consent, v)} />
                </Stack>
              </Callout>
            ) : null}
          </Stack>
        )}

        <Row gap="xs" wrap>
          <Button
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
          {saving ? <Spinner label={t('settings.saving')} labelHidden /> : null}
        </Row>
        {result && result.ok ? <Text size="sm" tone="success">{t('settings.saved')}</Text> : null}
        {result && !result.ok ? (
          <Callout tone="danger" title={result.saved ? t('settings.savedNotRunning') : t('settings.notSaved')}>
            <Stack gap="xs">
              {problems.map((p, i) => (
                <Text key={String(i)} size="sm">{p}</Text>
              ))}
            </Stack>
          </Callout>
        ) : null}
        {s.settingsProblems.length > 0 && !result ? (
          <Callout tone="warning" title={t('tip.problems', { count: s.settingsProblems.length })}>
            <Stack gap="xs">
              {s.settingsProblems.map((p, i) => (
                <Text key={String(i)} size="sm">{p}</Text>
              ))}
            </Stack>
          </Callout>
        ) : null}
        <Text size="xs" muted>{t('settings.file', { file: s.settingsFile })}</Text>
      </Stack>
    </Collapsible>
  );
}

function Help({ s }: { s: PanelState }) {
  const n = read(notice);
  return (
    <Stack gap="sm">
      <Heading level={2}>{t('help.title')}</Heading>
      <Row gap="xs" wrap>
        <Button
          size="sm"
          variant="outline"
          icon="copy"
          disabled={read(busy) !== null}
          onPress={() =>
            act('diag', async () => {
              const r = await ask<{ ok: boolean; error?: string }>('sr.diagnostics');
              if (r.ok) flash('help', t('help.diagnostics.done'));
              else flash('help', r.error ?? '', 'danger');
            })
          }
        >
          {t('help.diagnostics')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          icon="refresh"
          disabled={read(busy) !== null}
          onPress={() =>
            act('restart', async () => {
              const next = await ask<PanelState>('sr.restart', null, 60_000);
              showState(next);
              if (next.core.kind === 'ready') flash('help', t('help.done'));
              else flash('help', t('check.core.failed', { reason: next.core.reason ?? '?' }), 'danger');
            })
          }
        >
          {t('help.restart')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          icon="delete"
          disabled={read(busy) !== null}
          onPress={() =>
            act('clear', async () => {
              const r = await ask<{ ok: boolean }>('sr.clearCache');
              if (r.ok) flash('help', t('help.done'));
              else flash('help', t('help.failed'), 'danger');
            })
          }
        >
          {t('help.clearCache')}
        </Button>
      </Row>
      {n?.key === 'help' ? <Text size="sm" tone={n.tone}>{n.text}</Text> : null}
      <Text size="xs" muted>{t('help.versions', { plugin: s.versions.plugin, core: s.versions.core, relay: s.versions.relay ?? '-' })}</Text>
    </Stack>
  );
}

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
  return (
    <Stack gap="md">
      <Text size="sm" muted>{t('panel.intro')}</Text>
      {err ? <Callout tone="danger">{t('panel.noWorker', { error: err })}</Callout> : null}
      <Checks s={s} />
      <Separator />
      <Switches s={s} />
      <Separator />
      <SettingsSection s={s} />
      <Separator />
      <Help s={s} />
      {st.source === 'translated' || (st.source === 'user' && !['en', 'ja'].includes(env.locale.slice(0, 2).toLowerCase())) ? (
        <Text size="xs" muted>{t('panel.translatedStrings', { file: st.userFile })}</Text>
      ) : null}
    </Stack>
  );
}
