import { resolveSourceLanguage, translate } from '../translate/translate';
import { showNotice } from './bubble';
import { collectParagraphs, findContentRoot, paragraphText } from './page-content';

const MARKER_ATTR = 'data-tnyl-translated';
const TRANSLATION_CLASS = 'tnyl-translation';
const STYLE_ID = 'tnyl-page-translation-style';
const MAX_CONCURRENT = 3;

let started = false;
let startedHref = '';
let sessionId = 0;
let detectedLanguagePromise: Promise<string> | null = null;
let inflight = 0;
const queue: Array<() => void> = [];
let observer: IntersectionObserver | null = null;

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

async function translateParagraph(el: Element): Promise<void> {
  if (!el.isConnected || el.hasAttribute(MARKER_ATTR)) return;
  const mySession = sessionId;
  el.setAttribute(MARKER_ATTR, '');

  const text = paragraphText(el).trim();
  if (!text) return;

  const node = document.createElement('div');
  node.className = TRANSLATION_CLASS;
  node.setAttribute('data-tnyl-pending', '');
  node.textContent = '翻译中…';
  insertTranslationNode(el, node);

  try {
    const lang = await getSourceLanguage(text);
    if (mySession !== sessionId) { node.remove(); return; }
    const result = await translate(text, lang);
    if (mySession !== sessionId) { node.remove(); return; }
    node.removeAttribute('data-tnyl-pending');
    node.lang = result.targetLanguage;
    node.textContent = result.text;
  } catch (err) {
    if (mySession !== sessionId) { node.remove(); return; }
    const msg = err instanceof Error ? err.message : '翻译失败';
    console.warn('[叫你翻译你聋吗] 段落翻译失败:', msg);
    node.removeAttribute('data-tnyl-pending');
    node.textContent = `[翻译失败] ${msg}`;
    node.style.color = 'rgba(192, 57, 43, 0.85)';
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
        enqueue(() => translateParagraph(el));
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

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && 'sourceLanguage' in changes) {
    detectedLanguagePromise = null;
  }
});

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
