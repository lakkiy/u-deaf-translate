import { getLanguageDisplayName } from '../languages';
import triggerIconUrl from './trigger-icon.png?inline';

export type BubbleState =
  | { kind: 'trigger'; onClick: () => void }
  | { kind: 'translating' }
  | { kind: 'translated'; text: string; targetLanguage: string; uncertainLanguage?: string }
  | { kind: 'error'; message: string }
  | { kind: 'notice'; message: string };

export interface Anchor {
  x: number;
  y: number;
}

const HOST_ID = 'tnyl-bubble-host';
const BUBBLE_MAX_WIDTH = 360;
const BUBBLE_EST_HEIGHT = 80;
const GAP_PX = 12;
const VIEWPORT_PADDING = 8;

let hostEl: HTMLDivElement | null = null;
let bubbleEl: HTMLDivElement | null = null;
let currentState: BubbleState | null = null;
let noticeTimer: ReturnType<typeof setTimeout> | null = null;

function clearNoticeTimer(): void {
  if (noticeTimer !== null) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
}

function ensure(): { host: HTMLDivElement; bubble: HTMLDivElement } {
  if (hostEl && bubbleEl && document.documentElement.contains(hostEl)) {
    return { host: hostEl, bubble: bubbleEl };
  }

  const host = document.createElement('div');
  host.id = HOST_ID;
  // popover="manual" 进入浏览器 Top Layer，不会被页面原生 <dialog>/popover 遮挡
  // 注意：all: initial 会以行内 author 优先级覆盖 UA 的 [popover]:not(:popover-open) { display: none }，
  // 因此必须显式在 show/hide 中切换 display
  host.popover = 'manual';
  host.style.all = 'initial';
  host.style.setProperty('display', 'none', 'important');
  host.style.position = 'fixed';
  host.style.inset = 'auto';
  host.style.top = '0';
  host.style.left = '0';
  host.style.margin = '0';
  host.style.padding = '0';
  host.style.border = '0';
  host.style.background = 'transparent';
  host.style.overflow = 'visible';
  host.style.pointerEvents = 'none';

  document.documentElement.appendChild(host);

  const shadow = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = `
    :host {
      color-scheme: light dark;
      --bg: light-dark(#ffffff, #171a21);
      --color: light-dark(#111827, #f3f4f6);
      --hint: light-dark(#4b5563, #9ca3af);
      --border: 1px solid light-dark(rgba(17, 24, 39, 0.12), rgba(255, 255, 255, 0.12));
      --shadow: light-dark(0 8px 24px rgba(17, 24, 39, 0.12), 0 8px 28px rgba(0, 0, 0, 0.55));
      --error: light-dark(#dc2626, #f87171);
      --scroll-thumb: light-dark(rgba(17, 24, 39, 0.22), rgba(255, 255, 255, 0.24));
    }

    .bubble {
      pointer-events: auto;
      box-sizing: border-box;
      font: 14px/1.55 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      opacity: 1;
      transition: opacity 150ms cubic-bezier(0.22, 1, 0.36, 1), transform 150ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    @starting-style {
      .bubble { opacity: 0; }
    }

    .bubble.trigger,
    .bubble.translating {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 32px;
      height: 32px;
      user-select: none;
    }
    .bubble.trigger {
      cursor: pointer;
    }
    .bubble.trigger:hover {
      transform: scale(1.1);
    }
    .bubble.trigger img {
      width: 100%;
      height: 100%;
      display: block;
      pointer-events: none;
      -webkit-user-drag: none;
    }

    .bubble.translating {
      background: var(--bg);
      border: var(--border);
      border-radius: 8px;
      box-shadow: var(--shadow);
    }

    .bubble.info,
    .bubble.notice {
      position: relative;
      background: var(--bg);
      color: var(--color);
      border: var(--border);
      border-radius: 12px;
      box-shadow: var(--shadow);
      word-break: break-word;
    }
    .bubble.info {
      min-width: 180px;
      max-width: min(${BUBBLE_MAX_WIDTH}px, calc(100vw - 16px));
      padding: 13px 16px;
      user-select: text;
    }
    .bubble.notice {
      max-width: min(320px, calc(100vw - 32px));
      padding: 10px 14px;
      font-size: 13px;
      cursor: pointer;
    }

    .bubble.info .scroll {
      max-height: 56vh;
      overflow-y: auto;
      overscroll-behavior: contain;
      scrollbar-width: thin;
      scrollbar-color: var(--scroll-thumb) transparent;
    }

    .bubble.info.tail-top::before,
    .bubble.info.tail-bottom::before {
      content: '';
      position: absolute;
      width: 10px;
      height: 10px;
      background: var(--bg);
      transform: rotate(45deg);
    }
    .bubble.info.tail-top::before { top: -6px; border-left: var(--border); border-top: var(--border); }
    .bubble.info.tail-bottom::before { bottom: -6px; border-right: var(--border); border-bottom: var(--border); }
    .bubble.info.tail-left::before { left: 20px; }
    .bubble.info.tail-right::before { right: 20px; }

    .spinner {
      width: 14px;
      height: 14px;
      box-sizing: border-box;
      border: 2px solid light-dark(rgba(17, 24, 39, 0.16), rgba(255, 255, 255, 0.2));
      border-top-color: var(--color);
      border-radius: 50%;
      animation: tnyl-spin 0.8s linear infinite;
    }
    @keyframes tnyl-spin {
      to { transform: rotate(360deg); }
    }

    .translation {
      white-space: pre-wrap;
      line-height: 1.65;
    }
    .hint {
      margin-top: 8px;
      font-size: 13px;
      line-height: 1.45;
      color: var(--hint);
    }
    .error { color: var(--error); }

    @media (prefers-reduced-motion: reduce) {
      .bubble { transition: none; }
      .bubble.trigger:hover { transform: none; }
    }
  `;
  shadow.appendChild(style);

  const bubble = document.createElement('div');
  bubble.className = 'bubble info';
  bubble.dir = 'auto';
  bubble.addEventListener('mousedown', (event) => {
    // 点击触发图标时阻止浏览器先清空页面选区
    if (currentState?.kind === 'trigger') event.preventDefault();
  });
  bubble.addEventListener('click', () => {
    if (currentState?.kind === 'trigger') {
      currentState.onClick();
    } else if (currentState?.kind === 'notice') {
      hide();
    }
  });
  shadow.appendChild(bubble);

  hostEl = host;
  bubbleEl = bubble;
  return { host, bubble };
}

function renderState(bubble: HTMLDivElement, state: BubbleState): void {
  const cls =
    state.kind === 'trigger'
      ? 'trigger'
      : state.kind === 'translating'
        ? 'translating'
        : state.kind === 'notice'
          ? 'notice'
          : 'info';
  bubble.className = `bubble ${cls}`;
  bubble.replaceChildren();

  switch (state.kind) {
    case 'trigger': {
      const img = document.createElement('img');
      img.src = triggerIconUrl;
      img.alt = '翻译选中文本';
      bubble.appendChild(img);
      bubble.setAttribute('role', 'button');
      bubble.setAttribute('aria-label', '翻译选中文本');
      return;
    }
    case 'translating': {
      const spinner = document.createElement('div');
      spinner.className = 'spinner';
      bubble.appendChild(spinner);
      bubble.removeAttribute('role');
      bubble.setAttribute('aria-label', '翻译中');
      return;
    }
    case 'translated': {
      bubble.removeAttribute('role');
      bubble.removeAttribute('aria-label');
      const scroll = document.createElement('div');
      scroll.className = 'scroll';
      const translation = document.createElement('div');
      translation.className = 'translation';
      translation.lang = state.targetLanguage;
      translation.textContent = state.text;
      scroll.appendChild(translation);
      if (state.uncertainLanguage) {
        const hint = document.createElement('div');
        hint.className = 'hint';
        hint.textContent = `（源语言不确定，按${getLanguageDisplayName(state.uncertainLanguage)}判断）`;
        scroll.appendChild(hint);
      }
      bubble.appendChild(scroll);
      return;
    }
    case 'error': {
      bubble.removeAttribute('role');
      bubble.removeAttribute('aria-label');
      const scroll = document.createElement('div');
      scroll.className = 'scroll';
      const err = document.createElement('div');
      err.className = 'error';
      err.textContent = state.message;
      scroll.appendChild(err);
      bubble.appendChild(scroll);
      return;
    }
    case 'notice': {
      bubble.setAttribute('role', 'status');
      bubble.removeAttribute('aria-label');
      bubble.textContent = state.message;
      return;
    }
  }
}

function positionHost(host: HTMLDivElement, anchor: Anchor): void {
  // 先归零坐标再量尺寸，避免靠右边缘展开宽气泡时被视口挤压导致测量失准
  host.style.left = '0px';
  host.style.top = '0px';
  host.style.right = 'auto';

  const hostRect = host.getBoundingClientRect();
  const actualWidth = hostRect.width || 32;
  const actualHeight = hostRect.height || BUBBLE_EST_HEIGHT;

  let flipX = false;
  let flipY = false;

  let left = anchor.x + GAP_PX;
  const rightLimit = window.innerWidth - VIEWPORT_PADDING;
  if (left + actualWidth > rightLimit) {
    left = anchor.x - actualWidth - GAP_PX;
    flipX = true;
  }
  left = Math.max(VIEWPORT_PADDING, Math.min(left, rightLimit - actualWidth));

  let top = anchor.y + GAP_PX;
  if (top + actualHeight + VIEWPORT_PADDING > window.innerHeight) {
    top = anchor.y - actualHeight - GAP_PX;
    flipY = true;
  }
  top = Math.max(VIEWPORT_PADDING, top);

  host.style.left = `${left}px`;
  host.style.top = `${top}px`;

  if (bubbleEl?.classList.contains('info')) {
    bubbleEl.classList.add(flipY ? 'tail-bottom' : 'tail-top', flipX ? 'tail-right' : 'tail-left');
  }
}

export function show(state: BubbleState, anchor: Anchor): void {
  clearNoticeTimer();
  currentState = state;
  const { host, bubble } = ensure();
  renderState(bubble, state);
  host.style.setProperty('display', 'block', 'important');
  if (!host.matches(':popover-open')) host.showPopover();
  positionHost(host, anchor);
}

export function showNotice(message: string, durationMs = 2600): void {
  clearNoticeTimer();
  currentState = { kind: 'notice', message };
  const { host, bubble } = ensure();
  renderState(bubble, currentState);
  host.style.left = 'auto';
  host.style.right = '16px';
  host.style.top = '16px';
  host.style.setProperty('display', 'block', 'important');
  if (!host.matches(':popover-open')) host.showPopover();
  noticeTimer = setTimeout(() => {
    noticeTimer = null;
    if (currentState?.kind === 'notice') hide();
  }, durationMs);
}

export function hide(): void {
  clearNoticeTimer();
  currentState = null;
  if (!hostEl) return;
  if (hostEl.matches(':popover-open')) hostEl.hidePopover();
  hostEl.style.setProperty('display', 'none', 'important');
}

export function isTriggerShowing(): boolean {
  return currentState?.kind === 'trigger';
}

export function isEventInsideBubble(event: Event): boolean {
  if (!hostEl) return false;
  return event.composedPath().includes(hostEl);
}
