import { extractUsageFromResponse, recordUsage } from './translate/usage';

const MENU_ID = 'tnyl-translate-page';
const SELECTION_MENU_ID = 'tnyl-translate-selection';
const LLM_FETCH_TIMEOUT_MS = 60_000;

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: '翻译整页（沉浸式）',
      contexts: ['page'],
    });
    chrome.contextMenus.create({
      id: SELECTION_MENU_ID,
      title: '翻译 "%s"',
      contexts: ['selection'],
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;
  const message =
    info.menuItemId === MENU_ID
      ? { type: 'tnyl:translate-page' }
      : info.menuItemId === SELECTION_MENU_ID
        ? { type: 'tnyl:translate-selection', text: info.selectionText ?? '' }
        : null;
  if (!message) return;
  chrome.tabs.sendMessage(tab.id, message).catch((err) => {
    console.warn('[叫你翻译你聋吗] 当前页面无法翻译:', err);
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'tnyl:record-cache-hit') {
    const count = typeof message.count === 'number' && message.count > 0 ? message.count : 1;
    void recordUsage({
      requests: 0,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      cacheHits: count,
    });
    return;
  }
  if (message?.type !== 'tnyl:llm-fetch') return;
  (async () => {
    try {
      const parsedUrl = new URL(String(message.url ?? ''));
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        sendResponse({ ok: false, error: '端点 URL 必须以 http:// 或 https:// 开头' });
        return;
      }

      const resp = await fetch(parsedUrl, {
        method: 'POST',
        headers: message.headers,
        body: message.body,
        signal: AbortSignal.timeout(LLM_FETCH_TIMEOUT_MS),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        sendResponse({ ok: false, status: resp.status, error: `HTTP ${resp.status}: ${text.slice(0, 200)}` });
        return;
      }
      const data = await resp.json();
      void recordUsage(extractUsageFromResponse(data));
      sendResponse({ ok: true, status: resp.status, data });
    } catch (err) {
      const isTimeout = err instanceof DOMException && err.name === 'TimeoutError';
      const msg = isTimeout
        ? '请求超时（60s），请检查网络或本地服务状态'
        : err instanceof Error
          ? err.message
          : String(err);
      console.error('[叫你翻译你聋吗] LLM fetch 失败:', err);
      sendResponse({ ok: false, error: msg });
    }
  })();
  return true;
});
