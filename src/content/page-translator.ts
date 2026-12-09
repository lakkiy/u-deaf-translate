import { type BackendConfig, getConfig } from '../config';
import { pickTargetLanguage } from '../languages';
import { buildNumberedItemsPrompt, parseBatchTranslation } from '../translate/batch';
import { buildTextCacheKey, getCachedTexts, setCachedTexts } from '../translate/cache';
import { translateViaLlm } from '../translate/llm';
import { resolveSourceLanguage, translate } from '../translate/translate';
import { notifyCacheHit } from '../translate/usage';
import { showNotice } from './bubble';
import { collectParagraphs, findContentRoot, paragraphText } from './page-content';

const MARKER_ATTR = 'data-tnyl-translated';
const TRANSLATION_CLASS = 'tnyl-translation';
const STYLE_ID = 'tnyl-page-translation-style';
const MAX_CONCURRENT = 3;
const BATCH_FLUSH_DELAY_MS = 35;
const PAGE_BATCH_SHORT_THRESHOLD = 280;
const PAGE_BATCH_MAX_ITEMS = 6;
const PAGE_BATCH_MAX_CHARS = 800;

const PAGE_BATCH_SYSTEM_PROMPT =
  '你是专业网页翻译专家。请将用户提供的编号段落逐条准确、自然地翻译为{target_lang}。\n' +
  '规则：\n' +
  '1. 严格按 [1]、[2]、… 的编号逐条输出，每条占一行，条数和编号必须与输入完全一致。\n' +
  '2. 仅输出编号和对应译文，不要解释、不要加引号、不要合并或跳过条目。';

interface PendingParagraph {
  el: Element;
  text: string;
  node: HTMLElement;
  session: number;
}

let started = false;
let startedHref = '';
let sessionId = 0;
let detectedLanguagePromise: Promise<string> | null = null;
let useBatchMode: boolean | null = null;
let inflight = 0;
const queue: Array<() => void> = [];
let observer: IntersectionObserver | null = null;
let pendingBuffer: PendingParagraph[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function pageKey(href: string): string {
  return href.split('#', 1)[0] ?? href;
}

function injectStyle(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .${TRANSLATION_CLASS} {
      display: block;
      margin: 0.4em 0 0.6em 0;
      padding: 0.3em 0.6em;
      border-left: 3px solid rgba(127, 127, 127, 0.4);
      color: inherit;
      opacity: 0.92;
      font: inherit;
      white-space: pre-wrap;
      line-height: 1.55;
    }
    .${TRANSLATION_CLASS}[data-tnyl-pending] {
      opacity: 0.5;
      font-style: italic;
    }
  `;
  document.head.appendChild(style);
}

function enqueue(task: () => Promise<void>): void {
  const run = async () => {
    inflight++;
    try {
      await task();
    } finally {
      inflight--;
      const next = queue.shift();
      if (next) next();
    }
  };
  if (inflight < MAX_CONCURRENT) {
    void run();
  } else {
    queue.push(run);
  }
}

async function getSourceLanguage(sampleText: string): Promise<string> {
  if (!detectedLanguagePromise) {
    detectedLanguagePromise = resolveSourceLanguage(sampleText).then((r) => r.language);
    detectedLanguagePromise.catch(() => { detectedLanguagePromise = null; });
  }
  return detectedLanguagePromise;
}

function insertTranslationNode(el: Element, node: HTMLElement): void {
  if (el.tagName === 'TD' || el.tagName === 'TH') {
    el.appendChild(node);
    return;
  }
  const parent = el.parentElement;
  const display = parent ? getComputedStyle(parent).display : '';
  if (display === 'flex' || display === 'inline-flex' || display === 'grid' || display === 'inline-grid') {
    el.appendChild(node);
  } else {
    el.insertAdjacentElement('afterend', node);
  }
}

function renderSuccess(node: HTMLElement, text: string, targetLanguage: string): void {
  node.removeAttribute('data-tnyl-pending');
  node.lang = targetLanguage;
  node.textContent = text;
}

function renderError(node: HTMLElement, err: unknown): void {
  const msg = err instanceof Error ? err.message : '翻译失败';
  console.warn('[叫你翻译你聋吗] 段落翻译失败:', msg);
  node.removeAttribute('data-tnyl-pending');
  node.textContent = `[翻译失败] ${msg}`;
  node.style.color = 'rgba(192, 57, 43, 0.85)';
}

async function runSingleItem(item: PendingParagraph): Promise<void> {
  if (item.session !== sessionId) { item.node.remove(); return; }
  try {
    const lang = await getSourceLanguage(item.text);
    if (item.session !== sessionId) { item.node.remove(); return; }
    const result = await translate(item.text, lang);
    if (item.session !== sessionId) { item.node.remove(); return; }
    renderSuccess(item.node, result.text, result.targetLanguage);
  } catch (err) {
    if (item.session !== sessionId) { item.node.remove(); return; }
    renderError(item.node, err);
  }
}

export function groupShortParagraphs<T extends { text: string }>(items: readonly T[]): T[][] {
  const groups: T[][] = [];
  let bucket: T[] = [];
  let bucketChars = 0;

  const flushBucket = (): void => {
    if (bucket.length > 0) {
      groups.push(bucket);
      bucket = [];
      bucketChars = 0;
    }
  };

  for (const item of items) {
    if (item.text.length >= PAGE_BATCH_SHORT_THRESHOLD) {
      flushBucket();
      groups.push([item]);
      continue;
    }
    if (
      bucket.length >= PAGE_BATCH_MAX_ITEMS ||
      (bucket.length > 0 && bucketChars + item.text.length > PAGE_BATCH_MAX_CHARS)
    ) {
      flushBucket();
    }
    bucket.push(item);
    bucketChars += item.text.length;
  }
  flushBucket();
  return groups;
}

async function runBatchItems(
  group: PendingParagraph[],
  cfg: BackendConfig,
  targetLanguage: string,
  cacheKeys: string[],
): Promise<void> {
  const mySession = group[0]!.session;
  if (mySession !== sessionId) {
    for (const item of group) item.node.remove();
    return;
  }

  try {
    const raw = await translateViaLlm(
      buildNumberedItemsPrompt(group.map((g) => g.text)),
      targetLanguage,
      {
        ...cfg.custom,
        system: PAGE_BATCH_SYSTEM_PROMPT,
        promptTemplate: '{source_text}',
      },
    );
    if (mySession !== sessionId) {
      for (const item of group) item.node.remove();
      return;
    }

    const parsed = parseBatchTranslation(raw, group.length);
    if (!parsed) {
      // 专用单句模型未按编号输出时自动回退为逐段翻译
      useBatchMode = false;
      for (const item of group) enqueue(() => runSingleItem(item));
      return;
    }

    const toCache: Array<{ key: string; text: string }> = [];
    for (let i = 0; i < group.length; i++) {
      renderSuccess(group[i]!.node, parsed[i]!, targetLanguage);
      toCache.push({ key: cacheKeys[i]!, text: parsed[i]! });
    }
    void setCachedTexts(toCache);
  } catch (err) {
    if (mySession !== sessionId) {
      for (const item of group) item.node.remove();
      return;
    }
    for (const item of group) renderError(item.node, err);
  }
}

async function flushPendingBuffer(): Promise<void> {
  flushTimer = null;
  if (pendingBuffer.length === 0) return;
  const items = pendingBuffer;
  pendingBuffer = [];
  const mySession = items[0]!.session;
  if (mySession !== sessionId) {
    for (const item of items) item.node.remove();
    return;
  }

  let cfg: BackendConfig;
  try {
    cfg = await getConfig();
  } catch (err) {
    for (const item of items) renderError(item.node, err);
    return;
  }
  if (mySession !== sessionId) {
    for (const item of items) item.node.remove();
    return;
  }

  if (cfg.active !== 'custom' || useBatchMode === false) {
    for (const item of items) enqueue(() => runSingleItem(item));
    return;
  }

  let targetLanguage: string;
  try {
    const sourceLang = await getSourceLanguage(items[0]!.text);
    if (mySession !== sessionId) {
      for (const item of items) item.node.remove();
      return;
    }
    const explicitSource = Boolean(cfg.sourceLanguage && cfg.sourceLanguage !== 'auto');
    targetLanguage = pickTargetLanguage(sourceLang, cfg.targetLanguage, explicitSource);
  } catch (err) {
    for (const item of items) renderError(item.node, err);
    return;
  }

  const keyByItem = items.map((item) => buildTextCacheKey(cfg.custom, targetLanguage, item.text));
  const cachedMap = await getCachedTexts(keyByItem);
  if (mySession !== sessionId) {
    for (const item of items) item.node.remove();
    return;
  }

  const uncached: Array<{ item: PendingParagraph; cacheKey: string }> = [];
  let cacheHits = 0;
  for (let i = 0; i < items.length; i++) {
    const hit = cachedMap.get(keyByItem[i]!);
    if (hit !== undefined) {
      renderSuccess(items[i]!.node, hit, targetLanguage);
      cacheHits++;
    } else {
      uncached.push({ item: items[i]!, cacheKey: keyByItem[i]! });
    }
  }
  if (cacheHits > 0) notifyCacheHit(cacheHits);

  const groups = groupShortParagraphs(uncached.map((u) => ({ ...u, text: u.item.text })));
  for (const group of groups) {
    if (group.length >= 2) {
      enqueue(() =>
        runBatchItems(
          group.map((g) => g.item),
          cfg,
          targetLanguage,
          group.map((g) => g.cacheKey),
        ),
      );
    } else if (group.length === 1) {
      enqueue(() => runSingleItem(group[0]!.item));
    }
  }
}

function stageParagraph(el: Element): void {
  if (!el.isConnected || el.hasAttribute(MARKER_ATTR)) return;
  el.setAttribute(MARKER_ATTR, '');

  const text = paragraphText(el).trim();
  if (!text) return;

  const node = document.createElement('div');
  node.className = TRANSLATION_CLASS;
  node.setAttribute('data-tnyl-pending', '');
  node.textContent = '翻译中…';
  insertTranslationNode(el, node);

  pendingBuffer.push({ el, text, node, session: sessionId });
  if (flushTimer === null) {
    flushTimer = setTimeout(() => void flushPendingBuffer(), BATCH_FLUSH_DELAY_MS);
  }
}

function getObserver(): IntersectionObserver {
  if (observer) return observer;
  observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const el = entry.target;
        observer?.unobserve(el);
        stageParagraph(el);
      }
    },
    { rootMargin: '300px 0px' },
  );
  return observer;
}

function startPageTranslation(): void {
  const root = findContentRoot();
  const paragraphs = collectParagraphs(root).filter((el) => !el.hasAttribute(MARKER_ATTR));
  if (paragraphs.length === 0) {
    console.warn('[叫你翻译你聋吗] 未识别到正文段落');
    showNotice('当前页面未识别到可翻译的正文段落');
    return;
  }

  started = true;
  startedHref = location.href;
  sessionId++;
  injectStyle();

  const cls = (root.getAttribute('class') ?? '').split(/\s+/).filter(Boolean).slice(0, 2).join('.');
  console.log(
    `[叫你翻译你聋吗] 整页翻译启动，root: <${root.tagName.toLowerCase()}${root.id ? '#' + root.id : ''}${cls ? '.' + cls : ''}>，候选段落: ${paragraphs.length}`,
  );

  const obs = getObserver();
  for (const p of paragraphs) obs.observe(p);
}

function stopPageTranslation(): void {
  started = false;
  sessionId++;
  detectedLanguagePromise = null;
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  pendingBuffer = [];
  observer?.disconnect();
  observer = null;
  queue.length = 0;
  for (const node of document.querySelectorAll(`.${TRANSLATION_CLASS}`)) {
    node.remove();
  }
  for (const el of document.querySelectorAll(`[${MARKER_ATTR}]`)) {
    el.removeAttribute(MARKER_ATTR);
  }
  console.log('[叫你翻译你聋吗] 整页翻译已取消');
}

if (typeof navigation !== 'undefined') {
  navigation.addEventListener('currententrychange', () => {
    if (started && pageKey(location.href) !== pageKey(startedHref)) {
      stopPageTranslation();
    }
  });
}

if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && 'sourceLanguage' in changes) {
      detectedLanguagePromise = null;
    }
    if ((area === 'sync' || area === 'local') && ('active' in changes || 'custom' in changes)) {
      useBatchMode = null;
    }
  });
}

export function togglePageTranslation(): void {
  if (started && pageKey(location.href) !== pageKey(startedHref)) {
    stopPageTranslation();
  }
  if (started) {
    stopPageTranslation();
  } else {
    startPageTranslation();
  }
}
