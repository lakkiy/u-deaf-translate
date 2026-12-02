import {
  type BackendConfig,
  type BackendKind,
  getConfig,
  saveConfig,
} from '../config';
import { SOURCE_LANGUAGE_OPTIONS, TARGET_LANGUAGE_OPTIONS } from '../languages';

function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`[popup] missing #${id}`);
  return el as T;
}

function sourceLabel(code: string): string {
  return SOURCE_LANGUAGE_OPTIONS.find((o) => o.code === code)?.label ?? code;
}

function backendStatus(cfg: BackendConfig): { state: 'ok' | 'warn'; text: string } {
  if (cfg.active === 'chrome') {
    return { state: 'ok', text: '浏览器内置 · 离线可用' };
  }
  const ep = cfg.custom.endpoint.trim();
  if (!ep) {
    return { state: 'warn', text: '未填写端点地址，请前往设置' };
  }
  let host = ep;
  try { host = new URL(ep).host; } catch { /* keep raw */ }
  const suffix = cfg.custom.model.trim() ? ` · ${cfg.custom.model.trim()}` : '';
  return { state: 'ok', text: `${host}${suffix}` };
}

function render(cfg: BackendConfig): void {
  for (const btn of $<HTMLElement>('backendTabs').querySelectorAll<HTMLButtonElement>('[role="tab"]')) {
    btn.setAttribute('aria-selected', String(btn.dataset.backend === cfg.active));
  }

  const st = backendStatus(cfg);
  $('beStatus').dataset.state = st.state;
  $('beMeta').textContent = st.text;

  $('srcNote').textContent =
    cfg.sourceLanguage === 'auto'
      ? '源语言：自动识别'
      : `源语言：${sourceLabel(cfg.sourceLanguage)}`;

  $<HTMLSelectElement>('targetLanguage').value = cfg.targetLanguage;
}

async function init(): Promise<void> {
  $<HTMLImageElement>('logo').src = chrome.runtime.getURL('icons/icon-48.png');

  const sel = $<HTMLSelectElement>('targetLanguage');
  for (const { code, label } of TARGET_LANGUAGE_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = code;
    opt.textContent = label;
    sel.appendChild(opt);
  }

  let cfg = await getConfig();
  render(cfg);

  const persist = async (next: BackendConfig) => {
    cfg = next;
    render(cfg);
    try {
      await saveConfig(cfg);
    } catch (err) {
      console.error('[popup] 保存配置失败:', err);
    }
  };

  sel.addEventListener('change', () => {
    const targetLanguage = sel.value;
    // 目标撞上显式源语言时退回自动识别，避免锁死自译态
    const sourceLanguage = cfg.sourceLanguage === targetLanguage ? 'auto' : cfg.sourceLanguage;
    void persist({ ...cfg, sourceLanguage, targetLanguage });
  });

  const tabs = Array.from(
    $<HTMLElement>('backendTabs').querySelectorAll<HTMLButtonElement>('[role="tab"]'),
  );
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      const next = tab.dataset.backend as BackendKind;
      if (next && next !== cfg.active) void persist({ ...cfg, active: next });
    });
  }
  $('backendTabs').addEventListener('keydown', (event) => {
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
    const next = target.dataset.backend as BackendKind;
    if (next && next !== cfg.active) void persist({ ...cfg, active: next });
  });

  $('translatePage').addEventListener('click', async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id !== undefined) {
      await chrome.tabs.sendMessage(tab.id, { type: 'tnyl:translate-page' }).catch(() => {});
    }
    window.close();
  });

  $('openOptions').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
    window.close();
  });
}

void init();
