import { getLanguageDisplayName } from '../languages';

declare global {
  const Translator: TranslatorFactory;
  const LanguageDetector: LanguageDetectorFactory;

  interface TranslatorFactory {
    create(options: TranslatorCreateOptions): Promise<TranslatorInstance>;
  }
  interface TranslatorCreateOptions {
    sourceLanguage: string;
    targetLanguage: string;
    monitor?: (m: EventTarget) => void;
  }
  interface TranslatorInstance {
    translate(text: string): Promise<string>;
    destroy(): void;
  }

  interface LanguageDetectorFactory {
    create(): Promise<LanguageDetectorInstance>;
  }
  interface LanguageDetectorInstance {
    detect(text: string): Promise<DetectionResult[]>;
    destroy(): void;
  }
  interface DetectionResult {
    detectedLanguage: string;
    confidence: number;
  }
  interface DownloadProgressEvent extends Event {
    loaded: number;
  }
}

const CREATE_TIMEOUT_MS = 60_000;
const FAILED_RETRY_COOLDOWN_MS = 3_000;
const CONFIDENCE_THRESHOLD = 0.5;
const DETECT_SAMPLE_MAX_CHARS = 1000;
const TIMEOUT_SENTINEL = '__tnyl_timeout__';

export interface DetectResult {
  language: string;
  uncertain: boolean;
}

// 每次 destroyAll 递增，拦截切 tab / 超时后才 resolve 的延迟实例，防止泄漏 Chrome service count 配额
let generation = 0;

const liveTranslators = new Set<TranslatorInstance>();
const translatorPromises = new Map<string, Promise<TranslatorInstance>>();
const successfulPairs = new Set<string>();
let liveDetector: LanguageDetectorInstance | null = null;
let detectorPromise: Promise<LanguageDetectorInstance> | null = null;

function heuristicDetect(text: string): DetectResult {
  return { language: /[\u4e00-\u9fff]/.test(text) ? 'zh' : 'en', uncertain: true };
}

function getDetector(): Promise<LanguageDetectorInstance> {
  if (detectorPromise) return detectorPromise;
  const myGen = generation;
  const p = LanguageDetector.create().then(
    (d) => {
      if (myGen !== generation) {
        try { d.destroy(); } catch { /* ignore */ }
        throw new Error('LanguageDetector 已随页面隐藏释放');
      }
      liveDetector = d;
      return d;
    },
    (err) => {
      if (detectorPromise === p) detectorPromise = null;
      throw err;
    },
  );
  detectorPromise = p;
  return p;
}

export async function detectLanguage(text: string): Promise<DetectResult> {
  if (!('LanguageDetector' in self)) return heuristicDetect(text);
  try {
    const detector = await getDetector();
    const results = await detector.detect(text.slice(0, DETECT_SAMPLE_MAX_CHARS));
    const top = results[0];
    if (!top || top.detectedLanguage === 'und' || top.confidence < CONFIDENCE_THRESHOLD) {
      return { language: 'en', uncertain: true };
    }
    return { language: top.detectedLanguage, uncertain: false };
  } catch (err) {
    console.warn('[叫你翻译你聋吗] LanguageDetector 不可用，退回启发式判断:', err);
    return heuristicDetect(text);
  }
}

function getTranslator(sourceLanguage: string, targetLanguage: string): Promise<TranslatorInstance> {
  const key = `${sourceLanguage}:${targetLanguage}`;
  const cached = translatorPromises.get(key);
  if (cached) return cached;

  const promise = createTranslator(sourceLanguage, targetLanguage, key);
  promise.catch(() => {
    setTimeout(() => {
      if (translatorPromises.get(key) === promise) translatorPromises.delete(key);
    }, FAILED_RETRY_COOLDOWN_MS);
  });
  translatorPromises.set(key, promise);
  return promise;
}

async function createTranslator(
  sourceLanguage: string,
  targetLanguage: string,
  key: string,
): Promise<TranslatorInstance> {
  if (!('Translator' in self)) {
    throw new Error('浏览器内置翻译不可用（需 Chrome 138+ / Edge 148+ 桌面版），可在设置里换用其他翻译服务');
  }

  const myGen = generation;
  let timedOut = false;

  const createPromise = Translator.create({
    sourceLanguage,
    targetLanguage,
    monitor(m) {
      m.addEventListener('downloadprogress', (event) => {
        const progress = (event as DownloadProgressEvent).loaded;
        if (progress >= 1) return;
        console.log(`[叫你翻译你聋吗] 下载翻译模型: ${Math.round(progress * 100)}%`);
      });
    },
  });

  // 若在超时或页面隐藏后才 resolve，立即 destroy 避免泄漏配额
  createPromise.then(
    (inst) => {
      if (timedOut || myGen !== generation) {
        try { inst.destroy(); } catch { /* ignore */ }
      }
    },
    () => {},
  );

  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<TranslatorInstance>((_, reject) => {
    timerId = setTimeout(() => {
      timedOut = true;
      reject(new Error(TIMEOUT_SENTINEL));
    }, CREATE_TIMEOUT_MS);
  });

  try {
    const instance = await Promise.race([createPromise, timeoutPromise]);
    if (myGen !== generation) {
      try { instance.destroy(); } catch { /* ignore */ }
      throw new Error('页面已切换，请重试');
    }
    successfulPairs.add(key);
    liveTranslators.add(instance);
    return instance;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[叫你翻译你聋吗] Translator.create 失败:', err);
    const pairName = `${getLanguageDisplayName(sourceLanguage)} → ${getLanguageDisplayName(targetLanguage)}`;
    if (msg === TIMEOUT_SENTINEL) {
      throw new Error(`翻译模型加载超时（60s）：${pairName}`, { cause: err });
    }
    if (err instanceof DOMException && err.name === 'NotAllowedError') {
      throw new Error(`首次下载 ${pairName} 翻译模型需要点击触发`, { cause: err });
    }
    if (successfulPairs.has(key)) {
      throw new Error('Chrome 翻译次数超限，稍等几分钟或重启浏览器再试', { cause: err });
    }
    throw new Error(
      `${pairName} 翻译失败：可能 Chrome 限制了使用次数，或该语言对不支持。稍后重试或重启浏览器。`,
      { cause: err },
    );
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
  }
}

function friendlyTranslateError(err: unknown, sourceLanguage: string): string {
  if (err instanceof DOMException) {
    if (err.name === 'QuotaExceededError') return '这段文本过长，超出内置翻译单次长度限制';
    if (err.name === 'NotAllowedError') return '首次下载翻译模型需要点击触发';
  }
  const rawMessage = err instanceof Error ? err.message : String(err);
  if (/other generic failures/i.test(rawMessage)) {
    return `无法翻译这段文本（可能太短或不是有效的${getLanguageDisplayName(sourceLanguage)}内容）`;
  }
  if (/not available|unavailable/i.test(rawMessage)) {
    return '翻译服务暂不可用，稍后重试';
  }
  return `翻译失败：${rawMessage}`;
}

export async function translateViaChrome(
  text: string,
  sourceLanguage: string,
  targetLanguage: string,
): Promise<string> {
  const translator = await getTranslator(sourceLanguage, targetLanguage);
  // 按换行切分保留段落结构（Translator 直接翻译整段会把 \n 压成空格）
  const parts = text.split(/(\n+)/);
  const out: string[] = [];
  for (const part of parts) {
    if (!part.trim()) {
      out.push(part);
      continue;
    }
    try {
      out.push(await translator.translate(part));
    } catch (err) {
      console.error('[叫你翻译你聋吗] Translator.translate 失败:', err, '文本片段:', part.slice(0, 80));
      throw new Error(friendlyTranslateError(err, sourceLanguage), { cause: err });
    }
  }
  return out.join('');
}

function destroyAll(): void {
  generation++;
  for (const t of liveTranslators) {
    try { t.destroy(); } catch { /* ignore */ }
  }
  liveTranslators.clear();
  translatorPromises.clear();
  successfulPairs.clear();

  if (liveDetector) {
    try { liveDetector.destroy(); } catch { /* ignore */ }
    liveDetector = null;
  }
  detectorPromise = null;
}

window.addEventListener('pagehide', destroyAll);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') destroyAll();
});
