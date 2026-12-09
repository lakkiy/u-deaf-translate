import { getConfig } from '../config';
import { pickTargetLanguage } from '../languages';
import { buildBatchPrompt, parseBatchTranslation } from '../translate/batch';
import {
  buildYouTubeCacheScope,
  hashString,
  loadYouTubeVideoCache,
  saveYouTubeVideoCues,
} from '../translate/cache';
import { translateViaLlm } from '../translate/llm';
import { resolveSourceLanguage, translate } from '../translate/translate';
import { notifyCacheHit } from '../translate/usage';

export { buildBatchPrompt, parseBatchTranslation };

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

export type SubtitleDisplayMode = 'off' | 'bilingual' | 'translated-only';

interface RawCue {
  startMs: number;
  endMs: number;
  spokenEndMs: number;
  text: string;
}

interface TranslatedEntry {
  segments: string[];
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
const TOOLTIP_ID = 'tnyl-yt-tooltip';
const MENU_ID = 'tnyl-yt-menu';
const OVERLAY_ID = 'tnyl-yt-overlay';
const ACTIVE_PLAYER_CLASS = 'tnyl-yt-active';

const STEADY_LOOKAHEAD_MS = 25_000;
const LOOKAHEAD_WARMUP_MS = 4_000;
const MAX_CONCURRENT = 3;
const MAX_CONCURRENT_BATCHES = 2;
const BATCH_MAX_CUES = 5;
const BATCH_MAX_CHARS = 750;
const BATCH_CONTEXT_CUES = 2;
const BATCH_CONTEXT_MAX_GAP_MS = 10_000;
const TRACK_WAIT_TIMEOUT_MS = 5_000;
const MAX_CACHED_TRACKS = 20;
const ASR_MAX_GAP_MS = 2_000;
const ASR_SOFT_GAP_MS = 500;
const ASR_SOFT_DURATION_MS = 7_000;
const ASR_HARD_DURATION_MS = 10_000;
const ASR_SOFT_CHARS = 115;
const ASR_HARD_CHARS = 160;
const ASR_SOFT_CJK_CHARS = 46;
const ASR_HARD_CJK_CHARS = 68;
const CUE_LINGER_MS = 1_500;
const NOTICE_DURATION_MS = 3_500;

const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
const SENTENCE_END_RE = /[.!?。！？…]$/;
const ABBREV_END_RE =
  /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|eg|ie|e\.g|i\.e|No|Fig|Inc|Ltd|Co|U\.S|U\.K)\.$/i;
const CLAUSE_END_RE = /[,;:，；：]$/;
const SPEAKER_START_RE = /^(?:>>|[-–—]\s|♪|\[)/;
const CLAUSE_START_RE =
  /^(?:and|but|so|because|or|if|when|while|then|which|that|however|actually|basically)\b/i;
const DANGLING_END_RE =
  /\b(?:a|an|the|to|of|in|on|at|for|with|from|by|as|is|are|was|were|be|been|being|this|that|these|those|my|your|our|their|its|not|very|just|some|any|no|every|each|all|both|if|and|or|but|because|when|while|so|into|onto|about|like)$/i;
const NO_SPACE_BEFORE_RE = /^[,.;:!?'"’”)\]}、，。！？；：]/;

const SUBTITLE_BATCH_SYSTEM_PROMPT =
  '你是专业视频字幕翻译专家。请结合完整上下文，将用户提供的编号字幕逐条自然地翻译为{target_lang}。\n' +
  '规则：\n' +
  '1. 严格按 [1]、[2]、… 的编号逐条输出，每条占一行，条数和编号必须与输入完全一致。\n' +
  '2. 仅输出编号和对应译文，不要解释、不要加引号、不要合并或跳过条目。\n' +
  '3. 若一句话被停顿拆成相邻多条，请按整体语义连贯翻译，并在对应编号位置自然衔接，避免孤立直译造成的生硬割裂。\n' +
  '4. 如果输入中包含「前文参考」，仅用于理解语境和指代，切勿输出前文参考的译文。';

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
  const rawLines = text
    .replace(/\r\n?/g, '\n')
    // YouTube 字幕中非行首的 `>>` 表示切换说话人，拆成独立段落
    .replace(/\s+(?=>>)/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  if (rawLines.length === 0) return '';

  const paragraphs: string[] = [];
  for (const line of rawLines) {
    const prev = paragraphs[paragraphs.length - 1];
    if (!prev) {
      paragraphs.push(line);
      continue;
    }
    // 前一行已收句，或当前行以说话人/对白标记开头时保留段落分隔；其余视为单句折行合并
    if (SENTENCE_END_RE.test(prev) || SPEAKER_START_RE.test(line)) {
      paragraphs.push(line);
    } else {
      paragraphs[paragraphs.length - 1] = joinSegments(prev, line);
    }
  }
  return paragraphs.join('\n');
}

export function splitCueSegments(text: string): string[] {
  return text
    .split('\n')
    .map((part) => part.trim())
    .filter(Boolean);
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

function endsSentence(text: string): boolean {
  const trimmed = text.trimEnd();
  return SENTENCE_END_RE.test(trimmed) && !ABBREV_END_RE.test(trimmed);
}

interface SegToken {
  text: string;
  offsetMs: number;
}

function expandSegTokens(segs: readonly Json3Seg[], durMs: number): SegToken[] {
  const tokens: SegToken[] = [];
  let lastOffset = 0;

  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    const utf8 = typeof seg.utf8 === 'string' ? seg.utf8 : '';
    const offset =
      typeof seg.tOffsetMs === 'number' && seg.tOffsetMs >= 0
        ? Math.min(durMs, Math.round(seg.tOffsetMs))
        : lastOffset;
    lastOffset = Math.max(lastOffset, offset);
    if (!utf8) continue;

    // 单个 seg 内部若包含句末标点+空白（或 `>>` 切换说话人），按字符位置线性插值切分
    const nextSegOffset =
      i + 1 < segs.length && typeof segs[i + 1]?.tOffsetMs === 'number'
        ? Math.max(offset, Math.min(durMs, Math.round(segs[i + 1]!.tOffsetMs!)))
        : durMs;
    const spanMs = Math.max(0, nextSegOffset - offset);

    const parts = utf8.split(/(?<=[.!?。！？…])(?=\s+)|(?=\s+>>)/);
    if (parts.length === 1) {
      tokens.push({ text: utf8, offsetMs: offset });
      continue;
    }

    let consumed = 0;
    const totalLen = Math.max(1, utf8.length);
    for (const part of parts) {
      if (!part) continue;
      const partOffset = offset + Math.round((consumed / totalLen) * spanMs);
      tokens.push({ text: part, offsetMs: partOffset });
      consumed += part.length;
    }
  }

  return tokens;
}

function parseJson3Raw(body: string, isAsr: boolean): { raw: RawCue[]; hasAppend: boolean } {
  const payload = JSON.parse(body) as Json3Payload;
  const events = Array.isArray(payload.events) ? payload.events : [];
  const hasAppend = events.some((ev) => ev.aAppend === 1);
  const splitBySentence = isAsr || hasAppend;
  const raw: RawCue[] = [];

  for (const ev of events) {
    if (!Array.isArray(ev.segs) || ev.segs.length === 0) continue;

    const startMs = Math.max(0, Math.round(ev.tStartMs ?? 0));
    const durMs = Math.max(200, Math.round(ev.dDurationMs ?? 3000));
    const endMs = startMs + durMs;

    if (!splitBySentence) {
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
      const spokenEndMs = maxOffsetMs > 0 ? Math.min(endMs, startMs + maxOffsetMs + 600) : endMs;
      raw.push({ startMs, endMs, spokenEndMs, text });
      continue;
    }

    // ASR 轨道按词级 tOffsetMs 在句末标点处精确切分，避免把上一句尾和下一句头粘在同一条字幕里
    const tokens = expandSegTokens(ev.segs, durMs);
    if (tokens.length === 0) continue;

    let pieceText = '';
    let pieceStartOffset = tokens[0]!.offsetMs;
    let pieceLastOffset = pieceStartOffset;

    const emitPiece = (nextOffset: number | null): void => {
      const text = normalizeCueText(pieceText);
      pieceText = '';
      if (!text) return;
      const pStart = startMs + pieceStartOffset;
      const pEnd =
        nextOffset !== null
          ? Math.max(pStart + 200, startMs + nextOffset)
          : Math.max(pStart + 200, endMs);
      const pSpokenEnd =
        nextOffset !== null
          ? pEnd
          : pieceLastOffset > pieceStartOffset
            ? Math.min(pEnd, startMs + pieceLastOffset + 600)
            : pEnd;
      raw.push({ startMs: pStart, endMs: pEnd, spokenEndMs: pSpokenEnd, text });
    };

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      const nextTok = tokens[i + 1] ?? null;

      if (pieceText && SPEAKER_START_RE.test(tok.text.trimStart())) {
        emitPiece(tok.offsetMs);
        pieceStartOffset = tok.offsetMs;
      }

      if (!pieceText) {
        pieceStartOffset = tok.offsetMs;
      }
      pieceText += tok.text;
      pieceLastOffset = Math.max(pieceLastOffset, tok.offsetMs);

      if (endsSentence(pieceText)) {
        const nextOffset =
          nextTok && nextTok.offsetMs > pieceStartOffset
            ? nextTok.offsetMs
            : nextTok
              ? Math.min(durMs, pieceLastOffset + 200)
              : null;
        emitPiece(nextOffset);
        if (nextTok) {
          pieceStartOffset = nextOffset ?? nextTok.offsetMs;
          pieceLastOffset = pieceStartOffset;
        }
      }
    }

    emitPiece(null);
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
      const startsNewTurn =
        SPEAKER_START_RE.test(item.text) || item.text.includes('\n') || accText.includes('\n');
      const candidate = startsNewTurn ? '' : joinSegments(accText, item.text);
      const cjkCount = countCjk(candidate);
      const isCjk = cjkCount >= candidate.length / 2;
      const hardTooLong =
        !startsNewTurn &&
        (isCjk ? cjkCount > ASR_HARD_CJK_CHARS : candidate.length > ASR_HARD_CHARS);
      const softTooLong =
        !startsNewTurn &&
        (isCjk ? cjkCount > ASR_SOFT_CJK_CHARS : candidate.length > ASR_SOFT_CHARS);

      const reachedSoftLimit = nextDuration > ASR_SOFT_DURATION_MS || softTooLong;
      const naturalBreak =
        reachedSoftLimit &&
        !DANGLING_END_RE.test(accText) &&
        (gap >= ASR_SOFT_GAP_MS || CLAUSE_END_RE.test(accText) || CLAUSE_START_RE.test(item.text));

      if (
        startsNewTurn ||
        gap > ASR_MAX_GAP_MS ||
        nextDuration > ASR_HARD_DURATION_MS ||
        hardTooLong ||
        naturalBreak
      ) {
        flush();
        accStart = item.startMs;
        accEnd = item.endMs;
        accSpokenEnd = item.spokenEndMs;
        accText = item.text;
      } else {
        accText = candidate;
        accEnd = Math.max(accEnd, item.endMs);
        accSpokenEnd = Math.max(accSpokenEnd, item.spokenEndMs);
      }
    }

    if (endsSentence(accText)) {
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
    const parsed = parseJson3Raw(trimmed, isAsr);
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

export function findDisplayCueIndex(cues: readonly SubtitleCue[], timeMs: number): number {
  const activeIdx = findActiveCueIndex(cues, timeMs);
  if (activeIdx !== -1) return activeIdx;

  // 句间短停顿保留当前句一小会儿，避免阅读中途闪黑
  let lo = 0;
  let hi = cues.length - 1;
  let lastEnded = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid]!.endMs <= timeMs) {
      lastEnded = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (lastEnded !== -1 && timeMs - cues[lastEnded]!.endMs <= CUE_LINGER_MS) {
    return lastEnded;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// YouTube Watch 播放器双语字幕控制器
// ---------------------------------------------------------------------------

interface BatchTranslateResult {
  items: string[];
  targetLanguage: string;
}

interface ControllerDeps {
  translateFn?: typeof translate;
  translateBatchFn?: (
    items: string[],
    contextBefore: string[],
    sourceLang: string,
  ) => Promise<BatchTranslateResult | null>;
  resolveSourceLangFn?: typeof resolveSourceLanguage;
  getConfigFn?: typeof getConfig;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  loadVideoCacheFn?: typeof loadYouTubeVideoCache;
  saveVideoCacheFn?: typeof saveYouTubeVideoCues;
}

export function createYouTubeSubtitleController(deps: ControllerDeps = {}) {
  const translateFn = deps.translateFn ?? translate;
  const resolveSourceLangFn = deps.resolveSourceLangFn ?? resolveSourceLanguage;
  const getConfigFn = deps.getConfigFn ?? getConfig;
  const fetchFn = deps.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const nowFn = deps.nowFn ?? (() => Date.now());
  const loadVideoCacheFn = deps.loadVideoCacheFn ?? loadYouTubeVideoCache;
  const saveVideoCacheFn = deps.saveVideoCacheFn ?? saveYouTubeVideoCues;

  const capturedTracks = new Map<string, TrackCapture>();
  const ownFetchUrls = new Set<string>();
  const trackWaiters = new Map<string, Array<(track: TrackCapture) => void>>();

  let displayMode: SubtitleDisplayMode = 'off';
  let menuOpen = false;
  let sessionId = 0;
  let currentVideoId: string | null = null;
  let activeTrackUrl = '';
  let activeTrackLang = '';
  let activeCacheScope = '';
  let resolvedSourceLangPromise: Promise<string> | null = null;
  let useBatchMode: boolean | null = null;
  let resolvingBatchMode = false;
  let lookaheadWarmupUntil = 0;
  let warmupTimer: ReturnType<typeof setTimeout> | null = null;

  let cues: SubtitleCue[] = [];
  const translations = new Map<number, TranslatedEntry>();
  const persistedCacheHits = new Set<number>();
  const inFlightIndices = new Set<number>();
  let pendingQueue: number[] = [];
  let inFlightCount = 0;
  let lastRenderedIndex = -2;
  let lastRenderedKey = '';

  let playerEl: HTMLElement | null = null;
  let videoEl: HTMLVideoElement | null = null;
  let buttonEl: HTMLButtonElement | null = null;
  let tooltipEl: HTMLDivElement | null = null;
  let menuEl: HTMLDivElement | null = null;
  let overlayEl: HTMLDivElement | null = null;
  let ccObserver: MutationObserver | null = null;
  let domObserver: MutationObserver | null = null;
  let perfObserver: PerformanceObserver | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  let ignoringCcOff = false;

  const isEnabled = (): boolean => displayMode !== 'off';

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
      #${BUTTON_ID}[data-active="true"]::after {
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
      #${TOOLTIP_ID} {
        position: absolute;
        z-index: 66;
        pointer-events: none;
        padding: 5px 9px;
        border-radius: 4px;
        background: rgba(28, 28, 28, 0.9);
        color: #eeeeee;
        font-family: "YouTube Noto", Roboto, Arial, "PingFang SC", "Microsoft YaHei", sans-serif;
        font-size: 13px;
        font-weight: 500;
        line-height: 1.25;
        white-space: nowrap;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
      }
      #${TOOLTIP_ID}[hidden] {
        display: none !important;
      }
      #${MENU_ID} {
        position: absolute;
        z-index: 68;
        min-width: 184px;
        padding: 6px 0;
        border-radius: 12px;
        background: rgba(28, 28, 28, 0.94);
        backdrop-filter: blur(8px);
        color: #ffffff;
        font-family: "YouTube Noto", Roboto, Arial, "PingFang SC", "Microsoft YaHei", sans-serif;
        font-size: 13px;
        box-shadow: 0 4px 20px rgba(0, 0, 0, 0.45);
        user-select: none;
      }
      #${MENU_ID}[hidden] {
        display: none !important;
      }
      #${MENU_ID} .tnyl-yt-menu-title {
        padding: 6px 14px 8px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.12);
        margin-bottom: 4px;
        font-size: 12px;
        font-weight: 500;
        color: rgba(255, 255, 255, 0.65);
        text-align: left;
      }
      #${MENU_ID} .tnyl-yt-menu-item {
        display: flex;
        align-items: center;
        gap: 10px;
        width: 100%;
        padding: 9px 14px;
        border: 0;
        background: transparent;
        color: #ffffff;
        font: inherit;
        text-align: left;
        cursor: pointer;
      }
      #${MENU_ID} .tnyl-yt-menu-item:hover,
      #${MENU_ID} .tnyl-yt-menu-item:focus-visible {
        background: rgba(255, 255, 255, 0.12);
        outline: none;
      }
      #${MENU_ID} .tnyl-yt-menu-check {
        width: 16px;
        height: 16px;
        flex: 0 0 16px;
        fill: currentColor;
        opacity: 0;
      }
      #${MENU_ID} .tnyl-yt-menu-item[aria-checked="true"] .tnyl-yt-menu-check {
        opacity: 1;
      }
      #${MENU_ID} .tnyl-yt-menu-text {
        display: flex;
        flex-direction: column;
        gap: 1px;
      }
      #${MENU_ID} .tnyl-yt-menu-label {
        font-size: 13px;
        font-weight: 500;
        line-height: 1.3;
      }
      #${MENU_ID} .tnyl-yt-menu-desc {
        font-size: 11px;
        line-height: 1.2;
        color: rgba(255, 255, 255, 0.6);
      }
      #${OVERLAY_ID} {
        position: absolute;
        left: 50%;
        bottom: 64px;
        transform: translateX(-50%);
        max-width: min(88%, 920px);
        z-index: 60;
        pointer-events: none;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 6px;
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
        gap: 3px;
        padding: 6px 14px;
        border-radius: 6px;
        background: rgba(8, 8, 8, 0.78);
        color: #ffffff;
        text-shadow: 0 1px 2px rgba(0, 0, 0, 0.85);
        white-space: pre-wrap;
        word-break: break-word;
      }
      #${OVERLAY_ID} .tnyl-yt-trans {
        font-size: 1em;
        line-height: 1.38;
        font-weight: 500;
        color: #ffffff;
      }
      #${OVERLAY_ID} .tnyl-yt-orig {
        font-size: 0.8em;
        line-height: 1.32;
        color: rgba(255, 255, 255, 0.82);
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

    // 若用户已在看翻译字幕时切换了字幕语言（非首次等待触发），自动加载新轨
    if (
      !hadWaiters &&
      isEnabled() &&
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
        if (!isEnabled() && overlayEl) {
          overlayEl.hidden = true;
          overlayEl.replaceChildren();
        } else if (isEnabled()) {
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

  function getTooltipText(): string {
    if (displayMode === 'bilingual') return '字幕翻译 · 双语字幕';
    if (displayMode === 'translated-only') return '字幕翻译 · 仅显示译文';
    return '字幕翻译';
  }

  function positionAboveButton(el: HTMLElement, gapPx: number): void {
    el.hidden = false;
    if (!playerEl || !buttonEl) {
      el.style.left = '';
      el.style.right = '12px';
      el.style.bottom = '58px';
      return;
    }
    const playerRect = playerEl.getBoundingClientRect();
    const btnRect = buttonEl.getBoundingClientRect();
    if (playerRect.width <= 0 || btnRect.width <= 0) {
      el.style.left = '';
      el.style.right = '12px';
      el.style.bottom = '58px';
      return;
    }
    const elWidth = el.offsetWidth || el.getBoundingClientRect().width;
    const centerX = btnRect.left - playerRect.left + btnRect.width / 2;
    const maxLeft = Math.max(12, playerRect.width - elWidth - 12);
    const left = Math.min(Math.max(12, centerX - elWidth / 2), maxLeft);
    const bottom = Math.max(54, playerRect.bottom - btnRect.top + gapPx);
    el.style.right = '';
    el.style.left = `${Math.round(left)}px`;
    el.style.bottom = `${Math.round(bottom)}px`;
  }

  function ensureTooltip(): HTMLDivElement | null {
    if (!playerEl) return null;
    if (tooltipEl && playerEl.contains(tooltipEl)) return tooltipEl;
    const existing = playerEl.querySelector<HTMLDivElement>(`#${TOOLTIP_ID}`);
    if (existing) {
      tooltipEl = existing;
      return tooltipEl;
    }
    const el = document.createElement('div');
    el.id = TOOLTIP_ID;
    el.setAttribute('role', 'tooltip');
    el.hidden = true;
    playerEl.appendChild(el);
    tooltipEl = el;
    return tooltipEl;
  }

  function showTooltip(): void {
    if (menuOpen) return;
    const el = ensureTooltip();
    if (!el) return;
    el.textContent = getTooltipText();
    positionAboveButton(el, 10);
  }

  function hideTooltip(): void {
    if (tooltipEl) tooltipEl.hidden = true;
  }

  function updateMenuState(): void {
    if (!menuEl) return;
    const items = menuEl.querySelectorAll<HTMLButtonElement>('.tnyl-yt-menu-item');
    for (const item of items) {
      const itemMode = item.getAttribute('data-mode');
      item.setAttribute('aria-checked', String(itemMode === displayMode));
    }
  }

  function ensureMenu(): HTMLDivElement | null {
    if (!playerEl) return null;
    if (menuEl && playerEl.contains(menuEl)) return menuEl;
    const existing = playerEl.querySelector<HTMLDivElement>(`#${MENU_ID}`);
    if (existing) {
      menuEl = existing;
      return menuEl;
    }

    const el = document.createElement('div');
    el.id = MENU_ID;
    el.setAttribute('role', 'menu');
    el.setAttribute('aria-label', '字幕翻译选项');
    el.hidden = true;
    el.addEventListener('click', (event) => {
      event.stopPropagation();
    });

    const title = document.createElement('div');
    title.className = 'tnyl-yt-menu-title';
    title.textContent = '字幕翻译';
    el.appendChild(title);

    const options: Array<{ mode: SubtitleDisplayMode; label: string; desc?: string }> = [
      { mode: 'bilingual', label: '双语字幕', desc: '译文在上，原文在下' },
      { mode: 'translated-only', label: '仅显示译文' },
      { mode: 'off', label: '关闭' },
    ];

    const svgNS = 'http://www.w3.org/2000/svg';
    for (const opt of options) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'tnyl-yt-menu-item';
      item.setAttribute('role', 'menuitemradio');
      item.setAttribute('data-mode', opt.mode);
      item.setAttribute('aria-checked', String(opt.mode === displayMode));

      const check = document.createElementNS(svgNS, 'svg');
      check.setAttribute('class', 'tnyl-yt-menu-check');
      check.setAttribute('viewBox', '0 0 24 24');
      check.setAttribute('aria-hidden', 'true');
      const checkPath = document.createElementNS(svgNS, 'path');
      checkPath.setAttribute('d', 'M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z');
      check.appendChild(checkPath);
      item.appendChild(check);

      const textWrap = document.createElement('span');
      textWrap.className = 'tnyl-yt-menu-text';
      const labelEl = document.createElement('span');
      labelEl.className = 'tnyl-yt-menu-label';
      labelEl.textContent = opt.label;
      textWrap.appendChild(labelEl);
      if (opt.desc) {
        const descEl = document.createElement('span');
        descEl.className = 'tnyl-yt-menu-desc';
        descEl.textContent = opt.desc;
        textWrap.appendChild(descEl);
      }
      item.appendChild(textWrap);

      item.addEventListener('click', (event) => {
        event.stopPropagation();
        closeMenu();
        void setMode(opt.mode);
      });
      el.appendChild(item);
    }

    playerEl.appendChild(el);
    menuEl = el;
    return menuEl;
  }

  let menuListenersAttached = false;

  function onDocumentMouseDown(event: Event): void {
    if (!menuOpen) return;
    const target = event.target as Node | null;
    if (target && (menuEl?.contains(target) || buttonEl?.contains(target))) return;
    closeMenu();
  }

  function onDocumentKeyDown(event: KeyboardEvent): void {
    if (!menuOpen || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closeMenu();
    buttonEl?.focus();
  }

  function onViewportLayoutChange(): void {
    if (menuOpen) closeMenu();
    hideTooltip();
  }

  function attachMenuDismissListeners(): void {
    if (menuListenersAttached) return;
    menuListenersAttached = true;
    document.addEventListener('mousedown', onDocumentMouseDown, true);
    document.addEventListener('keydown', onDocumentKeyDown, true);
    document.addEventListener('fullscreenchange', onViewportLayoutChange);
    window.addEventListener('resize', onViewportLayoutChange);
  }

  function detachMenuDismissListeners(): void {
    if (!menuListenersAttached) return;
    menuListenersAttached = false;
    document.removeEventListener('mousedown', onDocumentMouseDown, true);
    document.removeEventListener('keydown', onDocumentKeyDown, true);
    document.removeEventListener('fullscreenchange', onViewportLayoutChange);
    window.removeEventListener('resize', onViewportLayoutChange);
  }

  function openMenu(): void {
    hideTooltip();
    const el = ensureMenu();
    if (!el) return;
    menuOpen = true;
    updateMenuState();
    positionAboveButton(el, 12);
    buttonEl?.setAttribute('aria-expanded', 'true');
    attachMenuDismissListeners();
  }

  function closeMenu(): void {
    menuOpen = false;
    detachMenuDismissListeners();
    if (menuEl) menuEl.hidden = true;
    buttonEl?.setAttribute('aria-expanded', 'false');
  }

  function toggleMenu(): void {
    if (menuOpen) {
      closeMenu();
    } else {
      openMenu();
    }
  }

  function updateButtonState(): void {
    if (!buttonEl) return;
    const active = isEnabled();
    buttonEl.setAttribute('data-active', String(active));
    buttonEl.setAttribute('aria-expanded', String(menuOpen));
    const label = getTooltipText();
    buttonEl.setAttribute('aria-label', label);
    buttonEl.setAttribute('data-title-no-tooltip', label);
    if (tooltipEl && !tooltipEl.hidden) {
      tooltipEl.textContent = label;
    }
    updateMenuState();
  }

  function clearWarmupTimer(): void {
    if (warmupTimer !== null) {
      clearTimeout(warmupTimer);
      warmupTimer = null;
    }
  }

  function resetLookaheadWarmup(): void {
    clearWarmupTimer();
    lookaheadWarmupUntil = nowFn() + LOOKAHEAD_WARMUP_MS;
    const mySession = sessionId;
    warmupTimer = setTimeout(() => {
      warmupTimer = null;
      if (mySession === sessionId && isEnabled()) {
        scheduleTranslations();
      }
    }, LOOKAHEAD_WARMUP_MS + 50);
  }

  function isWarmingUp(): boolean {
    return nowFn() < lookaheadWarmupUntil || Boolean(videoEl?.paused);
  }

  function resetTrackState(): void {
    activeTrackUrl = '';
    activeTrackLang = '';
    activeCacheScope = '';
    resolvedSourceLangPromise = null;
    cues = [];
    translations.clear();
    persistedCacheHits.clear();
    inFlightIndices.clear();
    pendingQueue = [];
    lastRenderedIndex = -2;
    lastRenderedKey = '';
  }

  function disable(): void {
    displayMode = 'off';
    sessionId++;
    clearWarmupTimer();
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

  async function hydrateVideoCache(mySession: number): Promise<void> {
    activeCacheScope = '';
    persistedCacheHits.clear();
    if (!currentVideoId || cues.length === 0) return;
    try {
      const cfg = await getConfigFn();
      if (mySession !== sessionId || cfg.active !== 'custom') return;
      const sourceLang = await resolveTrackSourceLanguage(cues[0]!.text);
      if (mySession !== sessionId) return;
      const explicitSource = Boolean(cfg.sourceLanguage && cfg.sourceLanguage !== 'auto');
      const targetLanguage = pickTargetLanguage(sourceLang, cfg.targetLanguage, explicitSource);
      const scope = buildYouTubeCacheScope(cfg.custom, targetLanguage, activeTrackLang);
      activeCacheScope = scope;

      const cached = await loadVideoCacheFn(currentVideoId, scope);
      if (mySession !== sessionId || cached.size === 0) return;

      for (let i = 0; i < cues.length; i++) {
        const hit = cached.get(hashString(cues[i]!.text));
        if (!hit || hit.length === 0) continue;
        translations.set(i, { segments: hit, targetLanguage });
        persistedCacheHits.add(i);
      }
    } catch (err) {
      console.warn('[叫你翻译你聋吗] 加载字幕缓存失败:', err);
    }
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
    await hydrateVideoCache(mySession);
    if (mySession !== sessionId) return;
    resetLookaheadWarmup();
    renderCurrentCue(true);
    scheduleTranslations();
  }

  async function enable(mode: Exclude<SubtitleDisplayMode, 'off'> = 'bilingual'): Promise<void> {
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

    displayMode = mode;
    const mySession = ++sessionId;
    updateButtonState();

    // 若之前已加载同一条轨且有缓存，直接恢复显示并继续预翻译
    if (track && track.url === activeTrackUrl && cues.length > 0) {
      playerEl.classList.add(ACTIVE_PLAYER_CLASS);
      resetLookaheadWarmup();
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

  async function setMode(nextMode: SubtitleDisplayMode): Promise<void> {
    if (nextMode === 'off') {
      disable();
      return;
    }
    if (isEnabled()) {
      displayMode = nextMode;
      updateButtonState();
      renderCurrentCue(true);
      return;
    }
    await enable(nextMode);
  }

  function toggle(): void {
    if (isEnabled()) {
      disable();
    } else {
      void enable('bilingual');
    }
  }

  function buildSegmentBox(
    seg: string,
    entry: TranslatedEntry | undefined,
    segIdx: number,
  ): HTMLDivElement {
    const box = document.createElement('div');
    box.className = 'tnyl-yt-box';

    // 电影字幕排版：译文在上，原文在下；多段时每段独立成组分开显示
    const trans = document.createElement('div');
    trans.className = 'tnyl-yt-trans';
    if (entry) {
      trans.lang = entry.targetLanguage;
      trans.textContent = entry.segments[segIdx] ?? entry.segments[0] ?? '';
      if (entry.error) trans.setAttribute('data-error', '');
    } else {
      trans.setAttribute('data-pending', '');
      trans.textContent = '翻译中…';
    }
    box.appendChild(trans);

    if (displayMode === 'bilingual') {
      const orig = document.createElement('div');
      orig.className = 'tnyl-yt-orig';
      orig.textContent = seg;
      box.appendChild(orig);
    }

    return box;
  }

  function renderCurrentCue(force = false): void {
    if (!isEnabled()) return;
    if (isAdShowing()) {
      hideOverlay();
      return;
    }
    const el = ensureOverlay();
    if (!el || cues.length === 0) return;

    const nowMs = (videoEl?.currentTime ?? 0) * 1000;
    const idx = findDisplayCueIndex(cues, nowMs);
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
    const segments = splitCueSegments(cue.text);
    const entry = translations.get(idx);
    if (entry && persistedCacheHits.delete(idx)) {
      notifyCacheHit(1);
    }

    const renderKey = [
      displayMode,
      idx,
      entry ? `${entry.error ? 'e' : 't'}:${entry.segments.join('\u0000')}` : 'pending',
    ].join('|');
    if (!force && renderKey === lastRenderedKey) return;

    const boxes: HTMLDivElement[] = [];
    for (let i = 0; i < segments.length; i++) {
      boxes.push(buildSegmentBox(segments[i]!, entry, i));
    }

    el.replaceChildren(...boxes);
    el.hidden = false;
    lastRenderedIndex = idx;
    lastRenderedKey = renderKey;
  }

  async function translateBatchViaBackend(
    items: string[],
    contextBefore: string[],
    sourceLang: string,
  ): Promise<BatchTranslateResult | null> {
    if (deps.translateBatchFn) {
      return deps.translateBatchFn(items, contextBefore, sourceLang);
    }
    const cfg = await getConfigFn();
    if (cfg.active !== 'custom') return null;
    const explicitSource = Boolean(cfg.sourceLanguage && cfg.sourceLanguage !== 'auto');
    const targetLanguage = pickTargetLanguage(sourceLang, cfg.targetLanguage, explicitSource);
    const userPrompt = buildBatchPrompt(items, contextBefore);
    const raw = await translateViaLlm(userPrompt, targetLanguage, {
      ...cfg.custom,
      system: SUBTITLE_BATCH_SYSTEM_PROMPT,
      promptTemplate: '{source_text}',
    });
    const parsed = parseBatchTranslation(raw, items.length);
    if (!parsed) return null;
    return { items: parsed, targetLanguage };
  }

  function collectContextBefore(firstCueIdx: number): string[] {
    const context: string[] = [];
    let anchorStart = cues[firstCueIdx]?.startMs ?? 0;
    for (let i = firstCueIdx - 1; i >= 0 && context.length < BATCH_CONTEXT_CUES; i--) {
      const prevCue = cues[i]!;
      if (anchorStart - prevCue.endMs > BATCH_CONTEXT_MAX_GAP_MS) break;
      context.unshift(prevCue.text.replace(/\n/g, ' / '));
      anchorStart = prevCue.startMs;
    }
    return context;
  }

  function pumpSingleQueue(mySession: number): void {
    const maxConcurrent = isWarmingUp() ? 1 : MAX_CONCURRENT;
    while (inFlightCount < maxConcurrent && pendingQueue.length > 0) {
      if (!isEnabled() || document.hidden || mySession !== sessionId) return;
      const idx = pendingQueue.shift();
      if (idx === undefined) return;
      if (translations.has(idx) || inFlightIndices.has(idx)) continue;

      const cue = cues[idx];
      if (!cue) continue;

      inFlightCount++;
      inFlightIndices.add(idx);

      void (async () => {
        try {
          const segments = splitCueSegments(cue.text);
          const sourceLang = await resolveTrackSourceLanguage(cue.text);
          if (mySession !== sessionId) return;
          const results = await Promise.all(segments.map((seg) => translateFn(seg, sourceLang)));
          if (mySession !== sessionId) return;
          const translatedSegments = results.map((r) => r.text);
          translations.set(idx, {
            segments: translatedSegments,
            targetLanguage: results[0]?.targetLanguage ?? 'zh-Hans',
          });
          if (activeCacheScope && currentVideoId) {
            void saveVideoCacheFn(currentVideoId, activeCacheScope, [
              { cueText: cue.text, segments: translatedSegments },
            ]);
          }
        } catch (err) {
          if (mySession !== sessionId) return;
          const msg = err instanceof Error ? err.message : '翻译失败';
          console.warn('[叫你翻译你聋吗] YouTube 字幕翻译失败:', msg);
          const count = Math.max(1, splitCueSegments(cue.text).length);
          translations.set(idx, {
            segments: Array.from({ length: count }, () => `[翻译失败] ${msg}`),
            targetLanguage: 'zh-Hans',
            error: true,
          });
        } finally {
          inFlightIndices.delete(idx);
          inFlightCount--;
          if (mySession === sessionId && isEnabled()) {
            if (idx === lastRenderedIndex) {
              renderCurrentCue(true);
            }
            pumpQueue(mySession);
          }
        }
      })();
    }
  }

  function pumpBatchQueue(mySession: number): void {
    const maxConcurrent = isWarmingUp() ? 1 : MAX_CONCURRENT_BATCHES;
    while (inFlightCount < maxConcurrent && pendingQueue.length > 0) {
      if (!isEnabled() || document.hidden || mySession !== sessionId) return;

      const batchIndices: number[] = [];
      let batchChars = 0;
      while (pendingQueue.length > 0 && batchIndices.length < BATCH_MAX_CUES) {
        const nextIdx = pendingQueue[0]!;
        if (translations.has(nextIdx) || inFlightIndices.has(nextIdx)) {
          pendingQueue.shift();
          continue;
        }
        const cue = cues[nextIdx];
        if (!cue) {
          pendingQueue.shift();
          continue;
        }
        if (batchIndices.length > 0) {
          const prevIdx = batchIndices[batchIndices.length - 1]!;
          if (nextIdx !== prevIdx + 1 || batchChars + cue.text.length > BATCH_MAX_CHARS) {
            break;
          }
        }
        pendingQueue.shift();
        batchIndices.push(nextIdx);
        batchChars += cue.text.length;
      }

      if (batchIndices.length === 0) return;

      inFlightCount++;
      for (const idx of batchIndices) inFlightIndices.add(idx);

      void (async () => {
        let fallbackToSingle = false;
        try {
          const sampleText = cues[batchIndices[0]!]!.text;
          const sourceLang = await resolveTrackSourceLanguage(sampleText);
          if (mySession !== sessionId) return;

          const items: string[] = [];
          const perCueCounts: number[] = [];
          for (const idx of batchIndices) {
            const segs = splitCueSegments(cues[idx]!.text);
            perCueCounts.push(segs.length);
            for (const s of segs) items.push(s);
          }

          const contextBefore = collectContextBefore(batchIndices[0]!);
          const batchResult = await translateBatchViaBackend(items, contextBefore, sourceLang);
          if (mySession !== sessionId) return;

          if (!batchResult || batchResult.items.length !== items.length) {
            // 专用单句模型（如 Hy-MT）未按编号格式返回时自动退回逐条翻译
            useBatchMode = false;
            fallbackToSingle = true;
            return;
          }

          let cursor = 0;
          const toCache: Array<{ cueText: string; segments: string[] }> = [];
          for (let i = 0; i < batchIndices.length; i++) {
            const idx = batchIndices[i]!;
            const count = perCueCounts[i]!;
            const segs = batchResult.items.slice(cursor, cursor + count);
            translations.set(idx, {
              segments: segs,
              targetLanguage: batchResult.targetLanguage,
            });
            toCache.push({ cueText: cues[idx]!.text, segments: segs });
            cursor += count;
          }
          if (activeCacheScope && currentVideoId && toCache.length > 0) {
            void saveVideoCacheFn(currentVideoId, activeCacheScope, toCache);
          }
        } catch (err) {
          if (mySession !== sessionId) return;
          const msg = err instanceof Error ? err.message : '翻译失败';
          console.warn('[叫你翻译你聋吗] YouTube 字幕批量翻译失败:', msg);
          for (const idx of batchIndices) {
            const count = Math.max(1, splitCueSegments(cues[idx]!.text).length);
            translations.set(idx, {
              segments: Array.from({ length: count }, () => `[翻译失败] ${msg}`),
              targetLanguage: 'zh-Hans',
              error: true,
            });
          }
        } finally {
          for (const idx of batchIndices) inFlightIndices.delete(idx);
          inFlightCount--;
          if (mySession === sessionId && isEnabled()) {
            if (fallbackToSingle) {
              pendingQueue = [...batchIndices, ...pendingQueue];
            } else if (batchIndices.includes(lastRenderedIndex)) {
              renderCurrentCue(true);
            }
            pumpQueue(mySession);
          }
        }
      })();
    }
  }

  function pumpQueue(mySession: number): void {
    if (!isEnabled() || document.hidden || mySession !== sessionId || pendingQueue.length === 0) {
      return;
    }
    if (useBatchMode === null) {
      if (resolvingBatchMode) return;
      resolvingBatchMode = true;
      void (async () => {
        try {
          if (deps.translateBatchFn) {
            useBatchMode = true;
          } else if (deps.translateFn) {
            useBatchMode = false;
          } else {
            const cfg = await getConfigFn();
            useBatchMode = cfg.active === 'custom';
          }
        } catch {
          useBatchMode = false;
        } finally {
          resolvingBatchMode = false;
          if (mySession === sessionId && isEnabled()) {
            pumpQueue(mySession);
          }
        }
      })();
      return;
    }

    if (useBatchMode) {
      pumpBatchQueue(mySession);
    } else {
      pumpSingleQueue(mySession);
    }
  }

  function scheduleTranslations(): void {
    if (!isEnabled() || document.hidden || cues.length === 0) return;
    const nowMs = (videoEl?.currentTime ?? 0) * 1000;
    let startIdx = findDisplayCueIndex(cues, nowMs);
    if (startIdx === -1) {
      startIdx = cues.findIndex((c) => c.endMs > nowMs);
      if (startIdx === -1) return;
    }

    const warmingUp = isWarmingUp();
    const nextQueue: number[] = [];
    let queuedChars = 0;
    for (let i = startIdx; i < cues.length; i++) {
      const cue = cues[i]!;
      if (cue.startMs > nowMs + STEADY_LOOKAHEAD_MS) break;
      if (!translations.has(i) && !inFlightIndices.has(i)) {
        if (warmingUp && nextQueue.length > 0) {
          const prevIdx = nextQueue[nextQueue.length - 1]!;
          if (
            i !== prevIdx + 1 ||
            nextQueue.length >= BATCH_MAX_CUES ||
            queuedChars + cue.text.length > BATCH_MAX_CHARS
          ) {
            break;
          }
        }
        nextQueue.push(i);
        queuedChars += cue.text.length;
      }
    }
    pendingQueue = nextQueue;
    pumpQueue(sessionId);
  }

  const onTimeUpdate = (): void => {
    if (!isEnabled()) return;
    renderCurrentCue();
    scheduleTranslations();
  };

  const onSeeked = (): void => {
    if (!isEnabled()) return;
    resetLookaheadWarmup();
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
      if (prevPressed === 'true' && nextPressed === 'false' && isEnabled() && !ignoringCcOff) {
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
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-controls', MENU_ID);
    btn.setAttribute('data-active', String(isEnabled()));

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

    btn.addEventListener('mouseenter', showTooltip);
    btn.addEventListener('mouseleave', hideTooltip);
    btn.addEventListener('focus', showTooltip);
    btn.addEventListener('blur', hideTooltip);
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleMenu();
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
    closeMenu();
    hideTooltip();
    disable();
    ccObserver?.disconnect();
    ccObserver = null;
    bindVideo(null);
    buttonEl?.remove();
    buttonEl = null;
    tooltipEl?.remove();
    tooltipEl = null;
    menuEl?.remove();
    menuEl = null;
    overlayEl?.remove();
    overlayEl = null;
    playerEl = null;
  }

  function handleNavigation(): void {
    const nextVideoId = getVideoId(location.href);
    if (nextVideoId !== currentVideoId) {
      closeMenu();
      hideTooltip();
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
    if (!document.hidden && isEnabled()) {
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
    useBatchMode = null;
    resolvedSourceLangPromise = null;
    if (!isEnabled()) return;
    // 切换后端/目标语言/源语言时清空当前译文缓存并按新设置重翻
    const mySession = ++sessionId;
    activeCacheScope = '';
    translations.clear();
    persistedCacheHits.clear();
    inFlightIndices.clear();
    pendingQueue = [];
    void hydrateVideoCache(mySession).then(() => {
      if (mySession !== sessionId || !isEnabled()) return;
      resetLookaheadWarmup();
      renderCurrentCue(true);
      scheduleTranslations();
    });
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
    toggleMenu,
    closeMenu,
    setMode,
    enable,
    disable,
    handleNavigation,
    handleResourceUrl,
    mountPlayerUi,
    isEnabled,
    isMenuOpen: () => menuOpen,
    getDisplayMode: () => displayMode,
    getCues: () => cues,
  };
}

if (typeof location !== 'undefined' && location.hostname === 'www.youtube.com') {
  createYouTubeSubtitleController().start();
}
