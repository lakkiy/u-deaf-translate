import { beforeEach, describe, expect, test } from 'bun:test';

type Listener = () => void;

const windowListeners = new Map<string, Listener[]>();
const docListeners = new Map<string, Listener[]>();
let visibilityState: 'visible' | 'hidden' = 'visible';

const fakeWindow = {
  addEventListener(type: string, fn: Listener) {
    const arr = windowListeners.get(type) ?? [];
    arr.push(fn);
    windowListeners.set(type, arr);
  },
};

const fakeDocument = {
  get visibilityState() {
    return visibilityState;
  },
  addEventListener(type: string, fn: Listener) {
    const arr = docListeners.get(type) ?? [];
    arr.push(fn);
    docListeners.set(type, arr);
  },
};

(globalThis as Record<string, unknown>).window = fakeWindow;
(globalThis as Record<string, unknown>).document = fakeDocument;
(globalThis as Record<string, unknown>).self = globalThis;

const { detectLanguage, translateViaChrome } = await import('../src/translate/chrome');

function triggerHide(): void {
  visibilityState = 'hidden';
  for (const fn of docListeners.get('visibilitychange') ?? []) fn();
  visibilityState = 'visible';
}

describe('Chrome 内置 AI 生命周期与兜底回归测试', () => {
  beforeEach(() => {
    triggerHide();
    delete (globalThis as Record<string, unknown>).LanguageDetector;
    delete (globalThis as Record<string, unknown>).Translator;
  });

  test('LanguageDetector 不存在或抛 NotAllowedError 时退回启发式，不拖垮 LLM 后端', async () => {
    expect(await detectLanguage('这是一段中文')).toEqual({ language: 'zh', uncertain: true });
    expect(await detectLanguage('Hello world')).toEqual({ language: 'en', uncertain: true });

    let attempts = 0;
    (globalThis as Record<string, unknown>).LanguageDetector = {
      create: async () => {
        attempts++;
        throw new DOMException('User gesture required', 'NotAllowedError');
      },
    };

    // 失败不能永久毒化缓存，两次调用都应回退启发式且下次仍可重试
    expect(await detectLanguage('中文测试')).toEqual({ language: 'zh', uncertain: true });
    expect(await detectLanguage('English test')).toEqual({ language: 'en', uncertain: true });
    expect(attempts).toBe(2);
  });

  test('detectLanguage 将超长文本截断至 1000 字符以内，防 QuotaExceededError', async () => {
    let receivedLen = 0;
    (globalThis as Record<string, unknown>).LanguageDetector = {
      create: async () => ({
        detect: async (input: string) => {
          receivedLen = input.length;
          return [{ detectedLanguage: 'en', confidence: 0.99 }];
        },
        destroy: () => {},
      }),
    };

    const res = await detectLanguage('a'.repeat(5000));
    expect(res).toEqual({ language: 'en', uncertain: false });
    expect(receivedLen).toBe(1000);
  });

  test('Translator 不存在时抛可读中文错误而非裸 ReferenceError', async () => {
    await expect(translateViaChrome('Hello', 'en', 'zh-Hans')).rejects.toThrow(
      '浏览器内置翻译不可用',
    );
  });

  test('translateViaChrome 按换行切分保留段落结构', async () => {
    const calls: string[] = [];
    (globalThis as Record<string, unknown>).Translator = {
      create: async () => ({
        translate: async (s: string) => {
          calls.push(s);
          return `[译]${s}`;
        },
        destroy: () => {},
      }),
    };

    const out = await translateViaChrome('First line\n\nSecond line', 'en', 'zh-Hans');
    expect(out).toBe('[译]First line\n\n[译]Second line');
    expect(calls).toEqual(['First line', 'Second line']);
  });

  test('切 tab 隐藏后才 resolve 的延迟 Translator 实例立即 destroy，不泄漏配额', async () => {
    let resolveCreate!: (inst: { translate: (s: string) => Promise<string>; destroy: () => void }) => void;
    let destroyed = false;

    (globalThis as Record<string, unknown>).Translator = {
      create: () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    };

    const pending = translateViaChrome('Hello', 'en', 'zh-Hans');
    // 切走 tab，递增 generation
    triggerHide();

    resolveCreate({
      translate: async () => '你好',
      destroy: () => {
        destroyed = true;
      },
    });

    await expect(pending).rejects.toThrow();
    expect(destroyed).toBe(true);
  });

  test('QuotaExceededError 与 Other generic failures 映射为可读中文错误', async () => {
    let mode: 'quota' | 'generic' = 'quota';
    (globalThis as Record<string, unknown>).Translator = {
      create: async () => ({
        translate: async () => {
          if (mode === 'quota') throw new DOMException('Too large', 'QuotaExceededError');
          throw new Error('Other generic failures occurred.');
        },
        destroy: () => {},
      }),
    };

    await expect(translateViaChrome('long', 'en', 'zh-Hans')).rejects.toThrow('超出内置翻译单次长度限制');
    mode = 'generic';
    await expect(translateViaChrome('Thu', 'en', 'zh-Hans')).rejects.toThrow('无法翻译这段文本');
  });
});
