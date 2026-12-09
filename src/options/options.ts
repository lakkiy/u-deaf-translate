import {
  BACKEND_LABEL,
  DEFAULT_CONFIG,
  type BackendConfig,
  type BackendKind,
  getConfig,
  saveConfig,
} from '../config';
import {
  COMMON_TARGET_CODES,
  reverseTarget,
  SOURCE_LANGUAGE_OPTIONS,
  TARGET_LANGUAGE_OPTIONS,
} from '../languages';
import { PARAM_PRESETS, PROMPT_PRESETS } from './prompts';
import {
  clearTranslationCache,
  getCacheStats,
  TEXT_CACHE_KEY,
  YT_CACHE_INDEX_KEY,
  YT_CACHE_PREFIX,
} from '../translate/cache';
import { clearUsageData, getUsageData, USAGE_STORAGE_KEY } from '../translate/usage';
import { renderUsageAndCacheDashboard } from './usage-chart';

function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const e = document.getElementById(id);
  if (!e) throw new Error(`[options] missing #${id}`);
  return e as T;
}
const val = (id: string): string => el<HTMLInputElement>(id).value;
const setVal = (id: string, v: string): void => { el<HTMLInputElement>(id).value = v; };

function setStatus(message: string, kind: '' | 'ok' | 'error' = ''): void {
  const status = el('status');
  status.textContent = message;
  status.className = kind;
  if (kind === 'ok' && message) {
    setTimeout(() => {
      if (status.textContent === message) {
        status.textContent = '修改后点击「保存设置」生效';
        status.className = '';
      }
    }, 2500);
  }
}

function activate(kind: BackendKind): void {
  for (const tab of document.querySelectorAll<HTMLButtonElement>('#backendTablist [role="tab"]')) {
    tab.setAttribute('aria-selected', String(tab.dataset.backend === kind));
  }
  for (const panel of document.querySelectorAll<HTMLElement>('[role="tabpanel"]')) {
    panel.hidden = panel.dataset.panel !== kind;
  }
}

function activeBackend(): BackendKind {
  const tab = document.querySelector<HTMLElement>('#backendTablist [role="tab"][aria-selected="true"]');
  return (tab?.dataset.backend as BackendKind) ?? 'chrome';
}

function fillSelect(id: string, opts: ReadonlyArray<{ code: string; label: string }>): void {
  const s = el(id);
  for (const o of opts) {
    const op = document.createElement('option');
    op.value = o.code;
    op.textContent = o.label;
    s.appendChild(op);
  }
}

function syncChips(): void {
  const cur = val('targetLanguage');
  for (const c of el('commonTargets').querySelectorAll<HTMLButtonElement>('.pill')) {
    c.setAttribute('aria-pressed', String(c.dataset.code === cur));
  }
}

function guardSameLanguage(changed: 'source' | 'target'): void {
  const s = val('sourceLanguage');
  const t = val('targetLanguage');
  if (s === 'auto' || s !== t) return;
  if (changed === 'source') {
    setVal('targetLanguage', reverseTarget(s));
  } else {
    setVal('sourceLanguage', 'auto');
  }
  syncChips();
}

function buildCommonChips(): void {
  const box = el('commonTargets');
  for (const code of COMMON_TARGET_CODES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pill';
    b.dataset.code = code;
    b.setAttribute('aria-pressed', 'false');
    b.textContent = TARGET_LANGUAGE_OPTIONS.find((o) => o.code === code)?.label ?? code;
    b.addEventListener('click', () => {
      setVal('targetLanguage', code);
      guardSameLanguage('target');
      syncChips();
    });
    box.appendChild(b);
  }
}

function swapLang(): void {
  const s = val('sourceLanguage');
  const t = val('targetLanguage');
  let newTarget = s === 'auto' ? reverseTarget(t) : s;
  if (newTarget === t) newTarget = reverseTarget(t);
  setVal('sourceLanguage', t);
  setVal('targetLanguage', newTarget);
  syncChips();
}

function normalizeJson(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    return JSON.stringify(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

function syncParamPresetHighlight(): void {
  const cur = normalizeJson(val('custom-extraParams'));
  const box = el('paramPresets');
  for (const btn of box.querySelectorAll<HTMLButtonElement>('.pill')) {
    const preset = PARAM_PRESETS.find((p) => p.id === btn.dataset.paramPreset);
    const matched = Boolean(preset && cur !== null && normalizeJson(preset.value) === cur);
    btn.setAttribute('aria-pressed', String(matched));
  }
}

function buildParamPresets(): void {
  const box = el('paramPresets');
  for (const p of PARAM_PRESETS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pill';
    b.dataset.paramPreset = p.id;
    b.setAttribute('aria-pressed', 'false');
    b.textContent = p.label;
    b.addEventListener('click', () => {
      setVal('custom-extraParams', p.value);
      syncParamPresetHighlight();
    });
    box.appendChild(b);
  }
  el('custom-extraParams').addEventListener('input', syncParamPresetHighlight);
}

function syncPresetHighlight(): void {
  const sys = val('custom-system');
  const tpl = val('custom-promptTemplate');
  const box = document.querySelector<HTMLElement>('.presets[data-presets="custom"]');
  if (!box) return;
  for (const btn of box.querySelectorAll<HTMLButtonElement>('.pill')) {
    const preset = PROMPT_PRESETS.find((p) => p.id === btn.dataset.preset);
    const matched = Boolean(preset && preset.system === sys && preset.userTemplate === tpl);
    btn.setAttribute('aria-pressed', String(matched));
  }
}

function buildPresets(): void {
  const box = document.querySelector<HTMLElement>('.presets[data-presets="custom"]');
  if (!box) return;
  for (const p of PROMPT_PRESETS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pill';
    b.dataset.preset = p.id;
    b.setAttribute('aria-pressed', 'false');
    b.textContent = p.label;
    b.addEventListener('click', () => {
      setVal('custom-system', p.system);
      setVal('custom-promptTemplate', p.userTemplate);
      syncPresetHighlight();
    });
    box.appendChild(b);
  }
  el('custom-system').addEventListener('input', syncPresetHighlight);
  el('custom-promptTemplate').addEventListener('input', syncPresetHighlight);
}

function insertAtCursor(area: HTMLTextAreaElement, text: string): void {
  const start = area.selectionStart ?? area.value.length;
  const end = area.selectionEnd ?? area.value.length;
  area.value = area.value.slice(0, start) + text + area.value.slice(end);
  const pos = start + text.length;
  area.focus();
  area.setSelectionRange(pos, pos);
  area.dispatchEvent(new Event('input'));
}

function wirePlaceholders(): void {
  for (const box of document.querySelectorAll<HTMLElement>('.placeholders')) {
    const targetId = box.dataset.phTarget;
    if (!targetId) continue;
    for (const b of box.querySelectorAll<HTMLElement>('.ph-btn')) {
      const text = b.dataset.ph ?? '';
      b.addEventListener('click', () => insertAtCursor(el<HTMLTextAreaElement>(targetId), text));
    }
  }
}

function wireEyes(): void {
  for (const btn of document.querySelectorAll<HTMLButtonElement>('.eye-btn')) {
    const id = btn.dataset.eye;
    if (!id) continue;
    btn.addEventListener('click', () => {
      const inp = el<HTMLInputElement>(id);
      const revealed = inp.type === 'password';
      inp.type = revealed ? 'text' : 'password';
      btn.textContent = revealed ? '隐藏' : '显示';
      btn.setAttribute('aria-pressed', String(revealed));
    });
  }
}

function resetCustomPrompts(): void {
  setVal('custom-system', DEFAULT_CONFIG.custom.system);
  setVal('custom-promptTemplate', DEFAULT_CONFIG.custom.promptTemplate);
  setVal('custom-extraParams', DEFAULT_CONFIG.custom.extraParams);
  syncParamPresetHighlight();
  syncPresetHighlight();
}

function wireResetPrompts(): void {
  for (const btn of document.querySelectorAll<HTMLElement>('.reset-prompt')) {
    btn.addEventListener('click', () => {
      resetCustomPrompts();
      setStatus('已恢复默认提示词与参数（未保存）');
    });
  }
}

function handleResetAll(): void {
  setVal('sourceLanguage', DEFAULT_CONFIG.sourceLanguage);
  setVal('targetLanguage', DEFAULT_CONFIG.targetLanguage);
  resetCustomPrompts();
  syncChips();
  setStatus('已恢复语言与提示词默认（保留 Key / 端点 / 模型；未保存）');
}

function loadIntoForm(cfg: BackendConfig): void {
  setVal('sourceLanguage', cfg.sourceLanguage);
  setVal('targetLanguage', cfg.targetLanguage);

  setVal('custom-endpoint', cfg.custom.endpoint);
  setVal('custom-apiKey', cfg.custom.apiKey);
  setVal('custom-model', cfg.custom.model);
  setVal('custom-extraParams', cfg.custom.extraParams);
  setVal('custom-system', cfg.custom.system);
  setVal('custom-promptTemplate', cfg.custom.promptTemplate);

  activate(cfg.active);
  syncChips();
  syncParamPresetHighlight();
  syncPresetHighlight();
}

function validateExtraParams(text: string): string | null {
  if (!text.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return '生成参数必须是 JSON 对象（{...}）';
    }
  } catch (err) {
    return `生成参数不是合法 JSON：${err instanceof Error ? err.message : String(err)}`;
  }
  return null;
}

function missingPlaceholders(active: BackendKind, tpl: string): string {
  if (active === 'chrome') return '';
  const miss: string[] = [];
  if (!tpl.includes('{source_text}')) miss.push('{source_text}');
  if (!tpl.includes('{target_lang}')) miss.push('{target_lang}');
  return miss.length > 0 ? `（注意：模板缺 ${miss.join(' / ')}）` : '';
}

async function handleSave(): Promise<void> {
  const cuErr = validateExtraParams(val('custom-extraParams'));
  if (cuErr) { setStatus(cuErr, 'error'); return; }

  guardSameLanguage('source');

  const active = activeBackend();
  const customTpl = val('custom-promptTemplate').trim()
    ? val('custom-promptTemplate')
    : DEFAULT_CONFIG.custom.promptTemplate;

  const cfg: BackendConfig = {
    active,
    sourceLanguage: val('sourceLanguage'),
    targetLanguage: val('targetLanguage'),
    custom: {
      endpoint: val('custom-endpoint').trim(),
      apiKey: val('custom-apiKey'),
      model: val('custom-model').trim(),
      system: val('custom-system'),
      promptTemplate: customTpl,
      extraParams: val('custom-extraParams').trim(),
    },
  };

  const warning = missingPlaceholders(active, cfg.custom.promptTemplate);

  try {
    await saveConfig(cfg);
    setStatus(`已保存 · 当前使用 ${BACKEND_LABEL[active]}${warning}`, warning ? 'error' : 'ok');
  } catch (err) {
    setStatus(`保存失败：${err instanceof Error ? err.message : String(err)}`, 'error');
  }
}

async function refreshUsageAndCache(): Promise<void> {
  try {
    const [usage, cache] = await Promise.all([getUsageData(), getCacheStats()]);
    renderUsageAndCacheDashboard(document, usage, cache);
  } catch (err) {
    console.warn('[options] 加载用量或缓存统计失败:', err);
  }
}

async function handleClearCache(): Promise<void> {
  try {
    await clearTranslationCache();
    await refreshUsageAndCache();
    setStatus('已清空本地译文缓存', 'ok');
  } catch (err) {
    setStatus(`清空缓存失败：${err instanceof Error ? err.message : String(err)}`, 'error');
  }
}

async function handleClearUsage(): Promise<void> {
  try {
    await clearUsageData();
    await refreshUsageAndCache();
    setStatus('已重置 Token 用量统计', 'ok');
  } catch (err) {
    setStatus(`重置用量失败：${err instanceof Error ? err.message : String(err)}`, 'error');
  }
}

async function init(): Promise<void> {
  el<HTMLImageElement>('logo').src = chrome.runtime.getURL('icons/icon-48.png');
  el('version').textContent = `v${chrome.runtime.getManifest().version}`;

  fillSelect('sourceLanguage', SOURCE_LANGUAGE_OPTIONS);
  fillSelect('targetLanguage', TARGET_LANGUAGE_OPTIONS);
  buildCommonChips();
  buildParamPresets();
  buildPresets();
  wirePlaceholders();
  wireEyes();
  wireResetPrompts();

  const tablist = el('backendTablist');
  const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  for (const tab of tabs) {
    tab.addEventListener('click', () => activate(tab.dataset.backend as BackendKind));
  }
  tablist.addEventListener('keydown', (event) => {
    const idx = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (idx === -1) return;
    let nextIdx = -1;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = tabs.length - 1;
    if (nextIdx === -1) return;
    event.preventDefault();
    const target = tabs[nextIdx];
    if (!target) return;
    target.focus();
    activate(target.dataset.backend as BackendKind);
  });

  el('swapLang').addEventListener('click', swapLang);
  el('sourceLanguage').addEventListener('change', () => guardSameLanguage('source'));
  el('targetLanguage').addEventListener('change', () => {
    guardSameLanguage('target');
    syncChips();
  });
  el('save').addEventListener('click', () => void handleSave());
  el('reset').addEventListener('click', handleResetAll);
  el('clearCacheBtn').addEventListener('click', () => void handleClearCache());
  el('clearUsageBtn').addEventListener('click', () => void handleClearUsage());

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const touched = Object.keys(changes).some(
      (k) =>
        k === USAGE_STORAGE_KEY ||
        k === TEXT_CACHE_KEY ||
        k === YT_CACHE_INDEX_KEY ||
        k.startsWith(YT_CACHE_PREFIX),
    );
    if (touched) void refreshUsageAndCache();
  });

  try {
    loadIntoForm(await getConfig());
  } catch (err) {
    setStatus(`加载配置失败：${err instanceof Error ? err.message : String(err)}`, 'error');
  }
  await refreshUsageAndCache();
}

document.addEventListener('DOMContentLoaded', () => void init());
