// Orca's own labels for the path to the Claude Command setting, per UI language of Orca.
// Generated from src/renderer/src/i18n/locales/*.json of the Orca source (v1.4.286); a missing
// label falls back to English. Keys: settings = settings.breadcrumb.settings, agents = auto.components.settings.Settings.8afa676615, claude = auto.lib.agent.catalog.0708ed89f1, command = auto.components.settings.AgentsPane.2e45ca29b6, reset = auto.components.settings.AgentsPane.5200dac9da.

export interface OrcaLabels {
  settings: string;
  agents: string;
  claude: string;
  command: string;
  reset: string;
}

export const ORCA_LABELS: Record<string, OrcaLabels> = {
  "de": {
    "settings": "Einstellungen",
    "agents": "Agenten",
    "claude": "Claude",
    "command": "Befehl",
    "reset": "Zurücksetzen"
  },
  "en": {
    "settings": "Settings",
    "agents": "Agents",
    "claude": "Claude",
    "command": "Command",
    "reset": "Reset"
  },
  "es": {
    "settings": "Ajustes",
    "agents": "Agentes",
    "claude": "Claude",
    "command": "Comando",
    "reset": "Reiniciar"
  },
  "fr": {
    "settings": "Paramètres",
    "agents": "Agents",
    "claude": "Claude",
    "command": "Commande",
    "reset": "Réinitialiser"
  },
  "ja": {
    "settings": "設定",
    "agents": "Agent",
    "claude": "Claude",
    "command": "コマンド",
    "reset": "リセット"
  },
  "ko": {
    "settings": "설정",
    "agents": "에이전트",
    "claude": "Claude",
    "command": "명령",
    "reset": "재설정"
  },
  "pt": {
    "settings": "Configurações",
    "agents": "Agentes",
    "claude": "Claude",
    "command": "Comando",
    "reset": "Redefinir"
  },
  "ru": {
    "settings": "Настройки",
    "agents": "Агенты",
    "claude": "Claude",
    "command": "Команда",
    "reset": "Сбросить"
  },
  "tr": {
    "settings": "Ayarlar",
    "agents": "Ajanlar",
    "claude": "Claude",
    "command": "Komut",
    "reset": "Sıfırla"
  },
  "zh-Hant": {
    "settings": "設定",
    "agents": "代理程式",
    "claude": "Claude",
    "command": "命令",
    "reset": "重設"
  },
  "zh": {
    "settings": "设置",
    "agents": "代理",
    "claude": "Claude",
    "command": "命令",
    "reset": "重置"
  }
};

/** The labels for Orca's UI language: the exact tag, then its language part, else English. */
export function orcaLabels(locale: string): OrcaLabels {
  const tag = locale.trim();
  const lower = tag.toLowerCase();
  const exact = Object.keys(ORCA_LABELS).find((k) => k.toLowerCase() === lower);
  if (exact) return ORCA_LABELS[exact];
  if (/^zh-(hant|tw|hk|mo)/.test(lower) && ORCA_LABELS['zh-Hant']) return ORCA_LABELS['zh-Hant'];
  return ORCA_LABELS[lower.split('-')[0]] ?? ORCA_LABELS.en;
}
