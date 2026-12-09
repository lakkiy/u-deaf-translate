import { type Anchor, hide, isEventInsideBubble, isTriggerShowing, show } from './bubble';
import { togglePageTranslation } from './page-translator';
import { resolveSourceLanguage, translate } from '../translate/translate';

const MIN_TEXT_LENGTH = 2;
const SHOW_TRIGGER_DELAY_MS = 150;
const SHOW_SPINNER_DELAY_MS = 200;

let currentSessionId = 0;
let pendingShowTimer: ReturnType<typeof setTimeout> | null = null;
let lastContextMenuPos: Anchor | null = null;

interface SelectionInfo {
  text: string;
  rect: DOMRect;
}

function getCurrentSelection(): SelectionInfo | null {
  const active = document.activeElement;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    const start = active.selectionStart;
    const end = active.selectionEnd;
    if (start == null || end == null || start === end) return null;
    const text = active.value.slice(start, end).trim();
    if (!text) return null;
    const r = active.getBoundingClientRect();
    return { text, rect: new DOMRect(r.right - 1, r.bottom - 1, 1, 1) };
  }

  const customExtractor = (
    window as unknown as { __tnylSelectionExtractor?: () => SelectionInfo | null }
  ).__tnylSelectionExtractor;
  if (customExtractor) return customExtractor();

  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const text = sel.toString().trim();
  if (!text) return null;
  return { text, rect: sel.getRangeAt(0).getBoundingClientRect() };
}

function clearPendingShow(): void {
  if (pendingShowTimer !== null) {
    clearTimeout(pendingShowTimer);
    pendingShowTimer = null;
  }
}

function dismissBubble(): void {
  clearPendingShow();
  // 递增 sessionId，确保关闭气泡后仍在飞的翻译回调不会把结果再弹回来
  currentSessionId++;
  hide();
}

function scheduleShowTrigger(mouseAnchor: Anchor | null): void {
  clearPendingShow();
  pendingShowTimer = setTimeout(() => {
    pendingShowTimer = null;
    handleSelection(mouseAnchor);
  }, SHOW_TRIGGER_DELAY_MS);
}

function handleSelection(mouseAnchor: Anchor | null): void {
  const sel = getCurrentSelection();
  if (!sel || sel.text.length < MIN_TEXT_LENGTH) return;

  const session = ++currentSessionId;
  const anchor: Anchor = mouseAnchor ?? { x: sel.rect.right, y: sel.rect.bottom };

  show(
    {
      kind: 'trigger',
      onClick: () => void runTranslation(sel.text, anchor, session),
    },
    anchor,
  );
}

async function runTranslation(text: string, anchor: Anchor, session: number): Promise<void> {
  if (session !== currentSessionId) return;

  const spinnerTimer = setTimeout(() => {
    if (session === currentSessionId) show({ kind: 'translating' }, anchor);
  }, SHOW_SPINNER_DELAY_MS);

  try {
    const detected = await resolveSourceLanguage(text);
    if (session !== currentSessionId) return;

    const result = await translate(text, detected.language);
    if (session !== currentSessionId) return;

    show(
      {
        kind: 'translated',
        text: result.text,
        targetLanguage: result.targetLanguage,
        uncertainLanguage: detected.uncertain ? detected.language : undefined,
      },
      anchor,
    );
  } catch (err) {
    if (session !== currentSessionId) return;
    const message = err instanceof Error ? err.message : '翻译失败';
    show({ kind: 'error', message }, anchor);
  } finally {
    clearTimeout(spinnerTimer);
  }
}

document.addEventListener('contextmenu', (event) => {
  lastContextMenuPos = { x: event.clientX, y: event.clientY };
});

document.addEventListener('mouseup', (event) => {
  if (event.button !== 0 || isEventInsideBubble(event)) return;
  scheduleShowTrigger({ x: event.clientX, y: event.clientY });
});

document.addEventListener('keyup', (event) => {
  if (event.shiftKey) scheduleShowTrigger(null);
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') dismissBubble();
});

document.addEventListener('selectionchange', () => {
  if (isTriggerShowing() && !getCurrentSelection()) dismissBubble();
});

window.addEventListener('blur', () => {
  if (isTriggerShowing()) dismissBubble();
});

document.addEventListener(
  'mousedown',
  (event) => {
    if (!isEventInsideBubble(event)) dismissBubble();
  },
  true,
);

window.addEventListener(
  'scroll',
  (event) => {
    if (!isEventInsideBubble(event)) dismissBubble();
  },
  { passive: true, capture: true },
);

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'tnyl:translate-page') {
    togglePageTranslation();
  } else if (message?.type === 'tnyl:translate-selection') {
    clearPendingShow();
    const sel = getCurrentSelection();
    const text = (sel?.text ?? message.text ?? '').trim();
    if (!text) return;
    const anchor: Anchor =
      lastContextMenuPos ??
      (sel ? { x: sel.rect.right, y: sel.rect.bottom } : { x: 16, y: 16 });
    void runTranslation(text, anchor, ++currentSessionId);
  }
});
