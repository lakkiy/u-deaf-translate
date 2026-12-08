export type BackendKind = 'chrome' | 'custom';

export const BACKEND_LABEL: Record<BackendKind, string> = {
  chrome: 'Chrome 自带',
  custom: '自定义端点',
};

export interface CustomBackendFields {
  endpoint: string;
  apiKey: string;
  model: string;
  system: string;
  promptTemplate: string;
  extraParams: string;
}

export interface BackendConfig {
  active: BackendKind;
  sourceLanguage: string;
  targetLanguage: string;
  custom: CustomBackendFields;
}

export const DEFAULT_CONFIG: BackendConfig = {
  active: 'chrome',
  sourceLanguage: 'auto',
  targetLanguage: 'zh-Hans',
  custom: {
    endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
    apiKey: '',
    model: '',
    system: '',
    promptTemplate:
      '请将以下文本翻译为{target_lang}，直接输出翻译结果，不要进行任何解释。\n\n{source_text}',
    extraParams: '{"chat_template_kwargs": {"enable_thinking": false}}',
  },
};

interface LocalSecrets {
  customApiKey?: string;
}

let cached: BackendConfig | null = null;
let boundOnChanged: typeof chrome.storage.onChanged | null = null;

function ensureStorageListener(): void {
  const onChanged = typeof chrome !== 'undefined' ? chrome.storage?.onChanged : undefined;
  if (!onChanged || boundOnChanged === onChanged) return;
  boundOnChanged = onChanged;
  onChanged.addListener((_changes, area) => {
    if (area === 'sync' || area === 'local') cached = null;
  });
}

export async function getConfig(): Promise<BackendConfig> {
  ensureStorageListener();
  if (cached) return cached;
  const [syncRaw, localRaw] = await Promise.all([
    chrome.storage.sync.get(),
    chrome.storage.local.get(['customApiKey']),
  ]);
  const stored = syncRaw as Partial<BackendConfig>;
  const secrets = localRaw as LocalSecrets;

  cached = {
    ...DEFAULT_CONFIG,
    ...stored,
    custom: {
      ...DEFAULT_CONFIG.custom,
      ...stored.custom,
      apiKey: secrets.customApiKey ?? '',
    },
  };
  return cached;
}

export async function saveConfig(cfg: BackendConfig): Promise<void> {
  const { custom, ...syncRest } = cfg;
  const { apiKey: customApiKey, ...syncCustom } = custom;
  await Promise.all([
    chrome.storage.sync.set({ ...syncRest, custom: syncCustom }),
    chrome.storage.local.set({ customApiKey }),
  ]);
  cached = null;
}
