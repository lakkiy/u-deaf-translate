import { getConfig } from '../config';
import { resolveSourceLanguage, translate } from '../translate/translate';

export interface SubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

export interface TrackCapture {
  url: string;
  videoId: string;
  lang: string;
  isAsr: boolean;
}

interface RawCue {
  startMs: number;
  endMs: number;
  spokenEndMs: number;
  text: string;
}

interface TranslatedEntry {
  text: string;
  targetLanguage: string;
  error?: boolean;
}

interface Json3Seg {
  utf8?: string;
  tOffsetMs?: number;
}

interface Json3Event {
  tStartMs?: number;
  dDurationMs?: number;
  aAppend?: number;
  segs?: Json3Seg[];
}

interface Json3Payload {
  events?: Json3Event[];
}

const STYLE_ID = 'tnyl-yt-style';
const BUTTON_ID = 'tnyl-yt-toggle';
const OVERLAY_ID = 'tnyl-yt-overlay';
const ACTIVE_PLAYER_CLASS = 'tnyl-yt-active';

const LOOKAHEAD_MS = 60_000;
const MAX_CONCURRENT = 3;
const TRACK_WAIT_TIMEOUT_MS = 5_000;
const MAX_CACHED_TRACKS = 20;
const ASR_MAX_GAP_MS = 1_200;
const ASR_MAX_DURATION_MS = 7_000;
const ASR_MAX_CHARS = 100;
const ASR_MAX_CJK_CHARS = 45;
const NOTICE_DURATION_MS = 3_500;

const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
const SENTENCE_END_RE = /[.!?。！？…]$/;
const NO_SPACE_BEFORE_RE = /^[,.;:!?'"’”)\]}、，。！？；：]/;

const LEGACY_LANG_MAP: Record<string, string> = {
  iw: 'he',
  in: 'id',
  ji: 'yi',
  'zh-cn': 'zh-Hans',
  'zh-sg': 'zh-Hans',
  'zh-hans': 'zh-Hans',
  'zh-tw': 'zh-Hant',
  'zh-hk': 'zh-Hant',
  'zh-mo': 'zh-Hant',
  'zh-hant': 'zh-Hant',
};

export function isWatchUrl(href: string): boolean {
  return getVideoId(href) !== null;
}

export function getVideoId(href: string): string | null {
  try {
    const url = new URL(href);
    if (url.pathname !== '/watch') return null;
    const v = url.searchParams.get('v')?.trim();
    return v ? v : null;
  } catch {
    return null;
  }
}

export function parseTimedtextUrl(urlStr: string): TrackCapture | null {
  try {
    const url = new URL(urlStr);
    if (!url.pathname.endsWith('/api/timedtext')) return null;
    const videoId = url.searchParams.get('v')?.trim();
    if (!videoId) return null;
    const lang = (url.searchParams.get('tlang') ?? url.searchParams.get('lang') ?? '').trim();
    const isAsr = url.searchParams.get('kind') === 'asr';
    return { url: urlStr, videoId, lang, isAsr };
  } catch {
    return null;
  }
}

export function normalizeTrackLang(raw: string): string {
  const cleaned = raw.trim().replace(/-orig$/i, '').replace(/-x-[a-z0-9-]+$/i, '');
  if (!cleaned) return '';
  const lower = cleaned.toLowerCase();
  const mapped = LEGACY_LANG_MAP[lower];
  if (mapped) return mapped;

  const parts = lower.split('-').filter(Boolean);
  const primary = parts[0] ?? '';
  if (!primary) return '';
  if (primary === 'zh') {
    const second = parts[1];
    if (second === 'hant' || second === 'tw' || second === 'hk' || second === 'mo') return 'zh-Hant';
    return 'zh-Hans';
  }
  return primary;
}

function normalizeCueText(text: string): string {
  return text.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)));
}

function joinSegments(prev: string, next: string): string {
  if (!prev) return next;
  if (!next) return prev;
  const lastChar = prev[prev.length - 1] ?? '';
  const firstChar = next[0] ?? '';
  if (CJK_RE.test(lastChar) || CJK_RE.test(firstChar) || NO_SPACE_BEFORE_RE.test(next)) {
    return prev + next;
  }
  return `${prev} ${next}`;
}

function countCjk(text: string): number {
  let count = 0;
  for (const ch of text) {
    if (CJK_RE.test(ch)) count++;
  }
  return count;
}

function parseJson3Raw(body: string): { raw: RawCue[]; hasAppend: boolean } {
  const payload = JSON.parse(body) as Json3Payload;
  const events = Array.isArray(payload.events) ? payload.events : [];
  const raw: RawCue[] = [];
  let hasAppend = false;

  for (const ev of events) {
    if (ev.aAppend === 1) hasAppend = true;
    if (!Array.isArray(ev.segs) || ev.segs.length === 0) continue;

    let joined = '';
    let maxOffsetMs = 0;
    for (const seg of ev.segs) {
      if (typeof seg.utf8 === 'string') joined += seg.utf8;
      if (typeof seg.tOffsetMs === 'number' && seg.tOffsetMs > maxOffsetMs) {
        maxOffsetMs = seg.tOffsetMs;
      }
    }

    const text = normalizeCueText(joined);
    if (!text) continue;

    const startMs = Math.max(0, Math.round(ev.tStartMs ?? 0));
    const durMs = Math.max(200, Math.round(ev.dDurationMs ?? 3000));
    const endMs = startMs + durMs;
    const spokenEndMs = maxOffsetMs > 0 ? Math.min(endMs, startMs + maxOffsetMs + 600) : endMs;
    raw.push({ startMs, endMs, spokenEndMs, text });
  }

  return { raw, hasAppend };
}

function parseXmlRaw(body: string): RawCue[] {
  const raw: RawCue[] = [];
  // 兼容 <text start="1.2" dur="2.3"> 和 <p t="1200" d="2300"> 两种 XML 格式
  const textTagRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
  for (const match of body.matchAll(textTagRe)) {
    const attrs = match[1] ?? '';
    const inner = (match[2] ?? '').replace(/<[^>]+>/g, '');
    const text = normalizeCueText(decodeXmlEntities(decodeXmlEntities(inner)));
    if (!text) continue;
    const startSec = parseFloat(/start="([^"]+)"/.exec(attrs)?.[1] ?? '0');
    const durSec = parseFloat(/dur="([^"]+)"/.exec(attrs)?.[1] ?? '3');
    const startMs = Math.max(0, Math.round((Number.isFinite(startSec) ? startSec : 0) * 1000));
    const durMs = Math.max(200, Math.round((Number.isFinite(durSec) ? durSec : 3) * 1000));
    raw.push({ startMs, endMs: startMs + durMs, spokenEndMs: startMs + durMs, text });
  }
  if (raw.length > 0) return raw;

  const pTagRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
  for (const match of body.matchAll(pTagRe)) {
    const attrs = match[1] ?? '';
    const inner = (match[2] ?? '').replace(/<[^>]+>/g, '');
    const text = normalizeCueText(decodeXmlEntities(decodeXmlEntities(inner)));
    if (!text) continue;
    const startMs = Math.max(0, parseInt(/\bt="(\d+)"/.exec(attrs)?.[1] ?? '0', 10));
    const durMs = Math.max(200, parseInt(/\bd="(\d+)"/.exec(attrs)?.[1] ?? '3000', 10));
    raw.push({ startMs, endMs: startMs + durMs, spokenEndMs: startMs + durMs, text });
  }
  return raw;
}

function finalizeMonotonic(cues: SubtitleCue[]): SubtitleCue[] {
  const out: SubtitleCue[] = [];
  for (let i = 0; i < cues.length; i++) {
    const cur = cues[i];
    if (!cur) continue;
    const next = cues[i + 1];
    let endMs = cur.endMs;
    if (next && endMs > next.startMs) {
      endMs = next.startMs;
    }
    if (endMs <= cur.startMs) continue;
    out.push({ startMs: cur.startMs, endMs, text: cur.text });
  }
  return out;
}

function mergeAsrRaw(raw: RawCue[]): SubtitleCue[] {
  if (raw.length === 0) return [];

  // ASR 的 dDurationMs 为滚动窗口预留了双行停留时长，实际语段结束应夹紧到下一条起点
  const trimmed: RawCue[] = raw.map((item, idx) => {
    const next = raw[idx + 1];
    const spokenEndMs = next
      ? Math.min(item.spokenEndMs, next.startMs)
      : item.spokenEndMs;
    return { ...item, spokenEndMs: Math.max(item.startMs + 200, spokenEndMs) };
  });

  const merged: SubtitleCue[] = [];
  let accStart = 0;
  let accEnd = 0;
  let accSpokenEnd = 0;
  let accText = '';

  const flush = (): void => {
    if (!accText) return;
    merged.push({ startMs: accStart, endMs: accEnd, text: accText });
    accText = '';
  };

  for (let i = 0; i < trimmed.length; i++) {
    const item = trimmed[i]!;
    if (!accText) {
      accStart = item.startMs;
      accEnd = item.endMs;
      accSpokenEnd = item.spokenEndMs;
      accText = item.text;
    } else {
      const gap = item.startMs - accSpokenEnd;
      const nextDuration = item.spokenEndMs - accStart;
      const cjkCount = countCjk(accText);
      const tooLong =
        cjkCount >= ASR_MAX_CJK_CHARS ||
        (cjkCount < accText.length / 2 && accText.length >= ASR_MAX_CHARS);

      if (gap > ASR_MAX_GAP_MS || nextDuration > ASR_MAX_DURATION_MS || tooLong) {
        flush();
        accStart = item.startMs;
        accEnd = item.endMs;
        accSpokenEnd = item.spokenEndMs;
        accText = item.text;
      } else {
        accText = joinSegments(accText, item.text);
        accEnd = Math.max(accEnd, item.endMs);
        accSpokenEnd = Math.max(accSpokenEnd, item.spokenEndMs);
      }
    }

    if (SENTENCE_END_RE.test(accText)) {
      flush();
    }
  }
  flush();

  return finalizeMonotonic(merged);
}

function mergeManualRaw(raw: RawCue[]): SubtitleCue[] {
  const grouped: SubtitleCue[] = [];
  for (const item of raw) {
    const prev = grouped[grouped.length - 1];
    if (prev && prev.startMs === item.startMs) {
      prev.text = `${prev.text}\n${item.text}`;
      prev.endMs = Math.max(prev.endMs, item.endMs);
    } else {
      grouped.push({ startMs: item.startMs, endMs: item.endMs, text: item.text });
    }
  }
  return finalizeMonotonic(grouped);
}

export function parseTimedtext(body: string, isAsr: boolean): SubtitleCue[] {
  const trimmed = body.trim();
  if (!trimmed) return [];

  let raw: RawCue[];
  let detectedAsr = isAsr;
  if (trimmed.startsWith('{')) {
    const parsed = parseJson3Raw(trimmed);
    raw = parsed.raw;
    if (parsed.hasAppend) detectedAsr = true;
  } else if (trimmed.startsWith('<')) {
    raw = parseXmlRaw(trimmed);
  } else {
    return [];
  }

  raw.sort((a, b) => a.startMs - b.startMs);
  return detectedAsr ? mergeAsrRaw(raw) : mergeManualRaw(raw);
}

export function findActiveCueIndex(cues: readonly SubtitleCue[], timeMs: number): number {
  let lo = 0;
  let hi = cues.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const cue = cues[mid]!;
    if (cue.startMs <= timeMs) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate === -1) return -1;
  return timeMs < cues[candidate]!.endMs ? candidate : -1;
}

// ---------------------------------------------------------------------------
// YouTube Watch 播放器双语字幕控制器
// ---------------------------------------------------------------------------

interface ControllerDeps {
  translateFn?: typeof translate;
  resolveSourceLangFn?: typeof resolveSourceLanguage;
  getConfigFn?: typeof getConfig;
  fetchFn?: typeof fetch;
}

export function createYouTubeSubtitleController(deps: ControllerDeps = {}) {
  const translateFn = deps.translateFn ?? translate;
  const resolveSourceLangFn = deps.resolveSourceLangFn ?? resolveSourceLanguage;
  const getConfigFn = deps.getConfigFn ?? getConfig;
  const fetchFn = deps.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));

  const capturedTracks = new Map<string, TrackCapture>();
  const ownFetchUrls = new Set<string>();
  const trackWaiters = new Map<string, Array<(track: TrackCapture) => void>>();

  let enabled = false;
  let sessionId = 0;
  let currentVideoId: string | null = null;
  let activeTrackUrl = '';
  let activeTrackLang = '';
  let resolvedSourceLangPromise: Promise<string> | null = null;

  let cues: SubtitleCue[] = [];
  const translations = new Map<number, TranslatedEntry>();
  const inFlightIndices = new Set<number>();
  let pendingQueue: number[] = [];
  let inFlightCount = 0;
  let lastRenderedIndex = -2;
  let lastRenderedKey = '';

  let playerEl: HTMLElement | null = null;
  let videoEl: HTMLVideoElement | null = null;
  let buttonEl: HTMLButtonElement | null = null;
  let overlayEl: HTMLDivElement | null = null;
  let ccObserver: MutationObserver | null = null;
  let domObserver: MutationObserver | null = null;
  let perfObserver: PerformanceObserver | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  let ignoringCcOff = false;

  function injectStyle(): void {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      /* 绝不能用 display: none 隐藏原生字幕：否则 YouTube ASR 滚动字幕测不到行高（offsetHeight=0），
         不会淘汰旧行，关闭双语后原文字幕会瞬间堆满半个屏幕 */
      .html5-video-player.${ACTIVE_PLAYER_CLASS} .ytp-caption-window-container {
        opacity: 0 !important;
        visibility: hidden !important;
        pointer-events: none !important;
      }
      #${BUTTON_ID} {
        position: relative;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        vertical-align: top;
      }
      #${BUTTON_ID} svg {
        width: 24px;
        height: 24px;
        fill: currentColor;
        opacity: 0.9;
        transition: opacity 120ms ease;
      }
      #${BUTTON_ID}:hover svg {
        opacity: 1;
      }
      #${BUTTON_ID}[aria-pressed="true"]::after {
        content: "";
        position: absolute;
        left: 50%;
        bottom: 6px;
        width: 20px;
        height: 3px;
        border-radius: 2px;
        background: #ff0000;
        transform: translateX(-50%);
      }
      #${OVERLAY_ID} {
        position: absolute;
        left: 50%;
        bottom: 64px;
        transform: translateX(-50%);
        max-width: min(88%, 920px);
        z-index: 60;
        pointer-events: none;
        text-align: center;
        font-family: "YouTube Noto", Roboto, system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
        font-size: clamp(14px, 1.8vw, 22px);
        transition: bottom 150ms ease;
      }
      .html5-video-player.ytp-autohide #${OVERLAY_ID} {
        bottom: 24px;
      }
      .html5-video-player.ytp-fullscreen #${OVERLAY_ID} {
        font-size: clamp(18px, 2.3vw, 30px);
        bottom: 84px;
      }
      .html5-video-player.ytp-fullscreen.ytp-autohide #${OVERLAY_ID} {
        bottom: 36px;
      }
      #${OVERLAY_ID}[hidden] {
        display: none !important;
      }
      #${OVERLAY_ID} .tnyl-yt-box {
        display: inline-flex;
        flex-direction: column;
        align-items: center;
        gap: 4px;
        padding: 6px 14px;
        border-radius: 6px;
        background: rgba(8, 8, 8, 0.78);
        color: #ffffff;
        text-shadow: 0 1px 2px rgba(0, 0, 0, 0.85);
        white-space: pre-wrap;
        word-break: break-word;
      }
      #${OVERLAY_ID} .tnyl-yt-orig {
        font-size: 0.86em;
        line-height: 1.35;
        opacity: 0.88;
      }
      #${OVERLAY_ID} .tnyl-yt-trans {
        font-size: 1em;
        line-height: 1.4;
        font-weight: 500;
        color: #ffffff;
      }
      #${OVERLAY_ID} .tnyl-yt-trans[data-pending] {
        opacity: 0.6;
        font-size: 0.84em;
      }
      #${OVERLAY_ID} .tnyl-yt-trans[data-error] {
        color: #fca5a5;
        font-size: 0.82em;
      }
      #${OVERLAY_ID} .tnyl-yt-notice {
        font-size: 0.86em;
        line-height: 1.4;
        color: #f3f4f6;
      }
      @media (prefers-reduced-motion: reduce) {
        #${BUTTON_ID} svg,
        #${OVERLAY_ID} {
          transition: none;
        }
      }
    `;
    (document.head ?? document.documentElement).appendChild(style);
  }

  function recordCapturedTrack(capture: TrackCapture): void {
    capturedTracks.set(capture.videoId, capture);
    if (capturedTracks.size > MAX_CACHED_TRACKS) {
      const oldestKey = capturedTracks.keys().next().value;
      if (oldestKey !== undefined) capturedTracks.delete(oldestKey);
    }

    const waiters = trackWaiters.get(capture.videoId);
    const hadWaiters = Boolean(waiters && waiters.length > 0);
    if (waiters && waiters.length > 0) {
      trackWaiters.delete(capture.videoId);
      for (const resolve of waiters) resolve(capture);
    }

    // 若用户已在看双语字幕时切换了字幕语言（非首次等待触发），自动加载新轨
    if (
      !hadWaiters &&
      enabled &&
      activeTrackUrl !== '' &&
      capture.videoId === currentVideoId &&
      capture.url !== activeTrackUrl
    ) {
      void loadTrackAndStart(capture, ++sessionId);
    }
  }

  function handleResourceUrl(url: string): void {
    if (ownFetchUrls.has(url)) return;
    const capture = parseTimedtextUrl(url);
    if (capture) recordCapturedTrack(capture);
  }

  function installResourceObserver(): void {
    if (perfObserver || typeof PerformanceObserver === 'undefined') return;
    try {
      perfObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          handleResourceUrl(entry.name);
        }
      });
      perfObserver.observe({ type: 'resource', buffered: true });
    } catch {
      // 某些环境不支持 buffered resource observer 时退回手动扫描
      if (typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function') {
        for (const entry of performance.getEntriesByType('resource')) {
          handleResourceUrl(entry.name);
        }
      }
    }
  }

  function waitForTrack(videoId: string, timeoutMs: number): Promise<TrackCapture | null> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (track: TrackCapture | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(track);
      };
      const timer = setTimeout(() => {
        const list = trackWaiters.get(videoId);
        if (list) {
          const next = list.filter((fn) => fn !== onTrack);
          if (next.length > 0) trackWaiters.set(videoId, next);
          else trackWaiters.delete(videoId);
        }
        done(null);
      }, timeoutMs);
      const onTrack = (track: TrackCapture) => done(track);
      const list = trackWaiters.get(videoId) ?? [];
      list.push(onTrack);
      trackWaiters.set(videoId, list);
    });
  }

  function clearNoticeTimer(): void {
    if (noticeTimer !== null) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
  }

  function ensureOverlay(): HTMLDivElement | null {
    if (!playerEl) return null;
    if (overlayEl && playerEl.contains(overlayEl)) return overlayEl;
    const existing = playerEl.querySelector<HTMLDivElement>(`#${OVERLAY_ID}`);
    if (existing) {
      overlayEl = existing;
      return overlayEl;
    }
    const el = document.createElement('div');
    el.id = OVERLAY_ID;
    el.hidden = true;
    el.setAttribute('aria-live', 'off');
    playerEl.appendChild(el);
    overlayEl = el;
    return overlayEl;
  }

  function showOverlayNotice(message: string, autoHide = true): void {
    const el = ensureOverlay();
    if (!el) return;
    clearNoticeTimer();
    const box = document.createElement('div');
    box.className = 'tnyl-yt-box';
    const line = document.createElement('div');
    line.className = 'tnyl-yt-notice';
    line.textContent = message;
    box.appendChild(line);
    el.replaceChildren(box);
    el.hidden = false;
    lastRenderedIndex = -2;
    lastRenderedKey = '';
    if (autoHide) {
      noticeTimer = setTimeout(() => {
        noticeTimer = null;
        if (!enabled && overlayEl) {
          overlayEl.hidden = true;
          overlayEl.replaceChildren();
        } else if (enabled) {
          renderCurrentCue(true);
        }
      }, NOTICE_DURATION_MS);
    }
  }

  function hideOverlay(): void {
    clearNoticeTimer();
    if (!overlayEl) return;
    overlayEl.hidden = true;
    overlayEl.replaceChildren();
    lastRenderedIndex = -2;
    lastRenderedKey = '';
  }

  function isAdShowing(): boolean {
    if (!playerEl) return false;
    return playerEl.classList.contains('ad-showing') || playerEl.classList.contains('ad-interrupting');
  }

  function updateButtonState(): void {
    if (!buttonEl) return;
    buttonEl.setAttribute('aria-pressed', String(enabled));
    const label = enabled ? '关闭双语字幕翻译' : '开启双语字幕翻译';
    buttonEl.title = label;
    buttonEl.setAttribute('aria-label', label);
  }

  function resetTrackState(): void {
    activeTrackUrl = '';
    activeTrackLang = '';
    resolvedSourceLangPromise = null;
    cues = [];
    translations.clear();
    inFlightIndices.clear();
    pendingQueue = [];
    lastRenderedIndex = -2;
    lastRenderedKey = '';
  }

  function disable(): void {
    enabled = false;
    sessionId++;
    pendingQueue = [];
    inFlightIndices.clear();
    playerEl?.classList.remove(ACTIVE_PLAYER_CLASS);
    hideOverlay();
    updateButtonState();
  }

  function getCcButton(): HTMLButtonElement | null {
    return playerEl?.querySelector<HTMLButtonElement>('.ytp-subtitles-button') ?? null;
  }

  function isCcUnavailable(ccBtn: HTMLButtonElement | null): boolean {
    if (!ccBtn) return true;
    if (ccBtn.disabled || ccBtn.getAttribute('aria-disabled') === 'true') return true;
    if (ccBtn.style.display === 'none') return true;
    return false;
  }

  async function resolveTrackSourceLanguage(sampleText: string): Promise<string> {
    if (!resolvedSourceLangPromise) {
      resolvedSourceLangPromise = (async () => {
        const cfg = await getConfigFn();
        if (cfg.sourceLanguage && cfg.sourceLanguage !== 'auto') {
          return cfg.sourceLanguage;
        }
        const normalized = normalizeTrackLang(activeTrackLang);
        if (normalized) return normalized;
        const detected = await resolveSourceLangFn(sampleText);
        return detected.language;
      })();
      resolvedSourceLangPromise.catch(() => {
        resolvedSourceLangPromise = null;
      });
    }
    return resolvedSourceLangPromise;
  }

  async function fetchTrackBody(url: string): Promise<string> {
    ownFetchUrls.add(url);
    try {
      const resp = await fetchFn(url, { credentials: 'include' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return await resp.text();
    } finally {
      // 保留 URL 一段时间，防止异步到达的 PerformanceObserver 条目重复捕获
      setTimeout(() => ownFetchUrls.delete(url), 5_000);
    }
  }

  async function triggerFreshTrackCapture(videoId: string, ccBtn: HTMLButtonElement | null): Promise<TrackCapture | null> {
    if (!ccBtn || isCcUnavailable(ccBtn)) return null;
    const waitPromise = waitForTrack(videoId, TRACK_WAIT_TIMEOUT_MS);
    const isPressed = ccBtn.getAttribute('aria-pressed') === 'true';

    ignoringCcOff = true;
    try {
      if (!isPressed) {
        ccBtn.click();
      } else {
        // CC 已亮但扩展尚未捕获到 timedtext（例如扩展热重载），轻切一次触发重新拉取
        ccBtn.click();
        await new Promise((r) => setTimeout(r, 120));
        ccBtn.click();
      }
    } finally {
      setTimeout(() => {
        ignoringCcOff = false;
      }, 300);
    }
    return waitPromise;
  }

  async function loadTrackAndStart(
    track: TrackCapture,
    mySession: number,
    allowStaleRetry = false,
  ): Promise<void> {
    showOverlayNotice('正在加载字幕…', false);
    let body = '';
    try {
      body = await fetchTrackBody(track.url);
    } catch (err) {
      if (mySession !== sessionId) return;
      if (allowStaleRetry && currentVideoId) {
        capturedTracks.delete(currentVideoId);
        const fresh = await triggerFreshTrackCapture(currentVideoId, getCcButton());
        if (mySession !== sessionId) return;
        if (fresh) {
          await loadTrackAndStart(fresh, mySession, false);
          return;
        }
      }
      console.warn('[叫你翻译你聋吗] 拉取 YouTube 字幕失败:', err);
      disable();
      showOverlayNotice('字幕加载失败，请重试');
      return;
    }

    if (mySession !== sessionId) return;

    const parsed = parseTimedtext(body, track.isAsr);
    if (parsed.length === 0) {
      if (allowStaleRetry && currentVideoId) {
        capturedTracks.delete(currentVideoId);
        const fresh = await triggerFreshTrackCapture(currentVideoId, getCcButton());
        if (mySession !== sessionId) return;
        if (fresh) {
          await loadTrackAndStart(fresh, mySession, false);
          return;
        }
      }
      disable();
      showOverlayNotice('未能解析到字幕内容');
      return;
    }

    resetTrackState();
    activeTrackUrl = track.url;
    activeTrackLang = track.lang;
    cues = parsed;
    playerEl?.classList.add(ACTIVE_PLAYER_CLASS);
    clearNoticeTimer();
    renderCurrentCue(true);
    scheduleTranslations();
  }

  async function enable(): Promise<void> {
    const videoId = getVideoId(location.href);
    if (!videoId || !playerEl) return;
    currentVideoId = videoId;

    const ccBtn = getCcButton();
    let track = capturedTracks.get(videoId) ?? null;
    const fromCache = track !== null;

    if (!track && isCcUnavailable(ccBtn)) {
      showOverlayNotice('当前视频没有可用字幕');
      return;
    }

    enabled = true;
    const mySession = ++sessionId;
    updateButtonState();

    // 若之前已加载同一条轨且有缓存，直接恢复显示并继续预翻译
    if (track && track.url === activeTrackUrl && cues.length > 0) {
      playerEl.classList.add(ACTIVE_PLAYER_CLASS);
      renderCurrentCue(true);
      scheduleTranslations();
      return;
    }

    if (!track) {
      showOverlayNotice('正在获取字幕…', false);
      track = await triggerFreshTrackCapture(videoId, ccBtn);
      if (mySession !== sessionId) return;
      if (!track) {
        disable();
        showOverlayNotice('未能获取字幕，请确认视频已开启字幕');
        return;
      }
    }

    await loadTrackAndStart(track, mySession, fromCache);
  }

  function toggle(): void {
    if (enabled) {
      disable();
    } else {
      void enable();
    }
  }

  function renderCurrentCue(force = false): void {
    if (!enabled) return;
    if (isAdShowing()) {
      hideOverlay();
      return;
    }
    const el = ensureOverlay();
    if (!el || cues.length === 0) return;

    const nowMs = (videoEl?.currentTime ?? 0) * 1000;
    const idx = findActiveCueIndex(cues, nowMs);
    if (idx === -1) {
      if (lastRenderedIndex !== -1 || force) {
        el.hidden = true;
        el.replaceChildren();
        lastRenderedIndex = -1;
        lastRenderedKey = '';
      }
      return;
    }

    const cue = cues[idx]!;
    const entry = translations.get(idx);
    const renderKey = `${idx}:${entry ? `${entry.error ? 'e' : 't'}:${entry.text}` : 'pending'}`;
    if (!force && renderKey === lastRenderedKey) return;

    const box = document.createElement('div');
    box.className = 'tnyl-yt-box';

    const orig = document.createElement('div');
    orig.className = 'tnyl-yt-orig';
    orig.textContent = cue.text;
    box.appendChild(orig);

    const trans = document.createElement('div');
    trans.className = 'tnyl-yt-trans';
    if (entry) {
      trans.lang = entry.targetLanguage;
      trans.textContent = entry.text;
      if (entry.error) trans.setAttribute('data-error', '');
    } else {
      trans.setAttribute('data-pending', '');
      trans.textContent = '翻译中…';
    }
    box.appendChild(trans);

    el.replaceChildren(box);
    el.hidden = false;
    lastRenderedIndex = idx;
    lastRenderedKey = renderKey;
  }

  function pumpQueue(mySession: number): void {
    while (inFlightCount < MAX_CONCURRENT && pendingQueue.length > 0) {
      if (!enabled || document.hidden || mySession !== sessionId) return;
      const idx = pendingQueue.shift();
      if (idx === undefined) return;
      if (translations.has(idx) || inFlightIndices.has(idx)) continue;

      const cue = cues[idx];
      if (!cue) continue;

      inFlightCount++;
      inFlightIndices.add(idx);

      void (async () => {
        try {
          const sourceLang = await resolveTrackSourceLanguage(cue.text);
          if (mySession !== sessionId) return;
          const result = await translateFn(cue.text, sourceLang);
          if (mySession !== sessionId) return;
          translations.set(idx, {
            text: result.text,
            targetLanguage: result.targetLanguage,
          });
        } catch (err) {
          if (mySession !== sessionId) return;
          const msg = err instanceof Error ? err.message : '翻译失败';
          console.warn('[叫你翻译你聋吗] YouTube 字幕翻译失败:', msg);
          translations.set(idx, {
            text: `[翻译失败] ${msg}`,
            targetLanguage: 'zh-Hans',
            error: true,
          });
        } finally {
          inFlightIndices.delete(idx);
          inFlightCount--;
          if (mySession === sessionId && enabled) {
            if (idx === lastRenderedIndex) renderCurrentCue(true);
            pumpQueue(mySession);
          }
        }
      })();
    }
  }

  function scheduleTranslations(): void {
    if (!enabled || document.hidden || cues.length === 0) return;
    const nowMs = (videoEl?.currentTime ?? 0) * 1000;
    const activeIdx = findActiveCueIndex(cues, nowMs);

    let startIdx = activeIdx;
    if (startIdx === -1) {
      startIdx = cues.findIndex((c) => c.endMs > nowMs);
      if (startIdx === -1) return;
    }

    const nextQueue: number[] = [];
    for (let i = startIdx; i < cues.length; i++) {
      const cue = cues[i]!;
      if (cue.startMs > nowMs + LOOKAHEAD_MS) break;
      if (!translations.has(i) && !inFlightIndices.has(i)) {
        nextQueue.push(i);
      }
    }
    pendingQueue = nextQueue;
    pumpQueue(sessionId);
  }

  const onTimeUpdate = (): void => {
    if (!enabled) return;
    renderCurrentCue();
    scheduleTranslations();
  };

  const onSeeked = (): void => {
    if (!enabled) return;
    renderCurrentCue(true);
    scheduleTranslations();
  };

  function bindVideo(video: HTMLVideoElement | null): void {
    if (videoEl === video) return;
    if (videoEl) {
      videoEl.removeEventListener('timeupdate', onTimeUpdate);
      videoEl.removeEventListener('seeked', onSeeked);
    }
    videoEl = video;
    if (videoEl) {
      videoEl.addEventListener('timeupdate', onTimeUpdate);
      videoEl.addEventListener('seeked', onSeeked);
    }
  }

  function watchCcButton(ccBtn: HTMLButtonElement | null): void {
    ccObserver?.disconnect();
    ccObserver = null;
    if (!ccBtn) return;

    let prevPressed = ccBtn.getAttribute('aria-pressed');
    ccObserver = new MutationObserver(() => {
      const nextPressed = ccBtn.getAttribute('aria-pressed');
      if (prevPressed === 'true' && nextPressed === 'false' && enabled && !ignoringCcOff) {
        disable();
      }
      prevPressed = nextPressed;
    });
    ccObserver.observe(ccBtn, { attributes: true, attributeFilter: ['aria-pressed'] });
  }

  function createToggleButton(): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.id = BUTTON_ID;
    btn.type = 'button';
    btn.className = 'ytp-button';
    btn.setAttribute('aria-pressed', String(enabled));

    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');

    // 简洁双语字幕图标（带「译」语义的圆角框 + 双行横条）
    const path = document.createElementNS(svgNS, 'path');
    path.setAttribute(
      'd',
      'M4 5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2H4zm0 2h16v10H4V7zm2.5 2.5v1.6h4.8V9.5H6.5zm6.5 0v1.6h4.5V9.5H13zm-6.5 3.4v1.8h11v-1.8h-11z',
    );
    svg.appendChild(path);
    btn.appendChild(svg);

    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      toggle();
    });
    return btn;
  }

  function mountPlayerUi(): void {
    if (!isWatchUrl(location.href)) {
      unmountPlayerUi();
      return;
    }

    // YouTube SPA 会把首页预览/Shorts 播放器留在隐藏 DOM 里，优先锚定主播放页 #movie_player
    const player =
      document.querySelector<HTMLElement>('#movie_player.html5-video-player, ytd-watch-flexy .html5-video-player') ??
      document.querySelector<HTMLElement>('.html5-video-player');
    const controls = player?.querySelector<HTMLElement>('.ytp-right-controls');
    if (!player || !controls) return;

    injectStyle();
    playerEl = player;
    bindVideo(player.querySelector<HTMLVideoElement>('video'));
    ensureOverlay();

    const ccBtn = getCcButton();
    watchCcButton(ccBtn);

    let btn = player.querySelector<HTMLButtonElement>(`#${BUTTON_ID}`);
    if (!btn) {
      btn = createToggleButton();
      if (ccBtn?.parentElement) {
        ccBtn.insertAdjacentElement('afterend', btn);
      } else {
        controls.prepend(btn);
      }
    }
    buttonEl = btn;
    updateButtonState();
  }

  function unmountPlayerUi(): void {
    disable();
    ccObserver?.disconnect();
    ccObserver = null;
    bindVideo(null);
    buttonEl?.remove();
    buttonEl = null;
    overlayEl?.remove();
    overlayEl = null;
    playerEl = null;
  }

  function handleNavigation(): void {
    const nextVideoId = getVideoId(location.href);
    if (nextVideoId !== currentVideoId) {
      disable();
      resetTrackState();
      currentVideoId = nextVideoId;
    }
    if (nextVideoId) {
      mountPlayerUi();
    } else {
      unmountPlayerUi();
    }
  }

  function handleVisibilityChange(): void {
    if (!document.hidden && enabled) {
      renderCurrentCue(true);
      scheduleTranslations();
    }
  }

  function handleConfigChange(changes: Record<string, unknown>, area: string): void {
    if (area !== 'sync' && area !== 'local') return;
    if (
      !('active' in changes) &&
      !('sourceLanguage' in changes) &&
      !('targetLanguage' in changes) &&
      !('custom' in changes) &&
      !('customApiKey' in changes)
    ) {
      return;
    }
    if (!enabled) return;
    // 切换后端/目标语言/源语言时清空当前译文缓存并按新设置重翻
    sessionId++;
    resolvedSourceLangPromise = null;
    translations.clear();
    inFlightIndices.clear();
    pendingQueue = [];
    renderCurrentCue(true);
    scheduleTranslations();
  }

  function start(): void {
    installResourceObserver();
    currentVideoId = getVideoId(location.href);

    const onReady = () => {
      mountPlayerUi();
      if (!domObserver && document.body) {
        domObserver = new MutationObserver(() => {
          if (buttonEl?.isConnected && videoEl?.isConnected) return;
          if (isWatchUrl(location.href)) mountPlayerUi();
        });
        domObserver.observe(document.body, { childList: true, subtree: true });
      }
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', onReady, { once: true });
    } else {
      onReady();
    }

    window.addEventListener('yt-navigate-finish', handleNavigation);
    if (typeof navigation !== 'undefined') {
      navigation.addEventListener('currententrychange', handleNavigation);
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);
    if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
      chrome.storage.onChanged.addListener(handleConfigChange);
    }
  }

  function destroy(): void {
    unmountPlayerUi();
    domObserver?.disconnect();
    domObserver = null;
    perfObserver?.disconnect();
    perfObserver = null;
    window.removeEventListener('yt-navigate-finish', handleNavigation);
    if (typeof navigation !== 'undefined') {
      navigation.removeEventListener('currententrychange', handleNavigation);
    }
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
      chrome.storage.onChanged.removeListener(handleConfigChange);
    }
  }

  return {
    start,
    destroy,
    toggle,
    enable,
    disable,
    handleNavigation,
    handleResourceUrl,
    mountPlayerUi,
    isEnabled: () => enabled,
    getCues: () => cues,
  };
}

if (typeof location !== 'undefined' && location.hostname === 'www.youtube.com') {
  createYouTubeSubtitleController().start();
}
