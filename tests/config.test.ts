import { beforeEach, describe, expect, test } from 'bun:test';
import { PARAM_PRESETS, PROMPT_PRESETS } from '../src/options/prompts';

type ChangeListener = (changes: Record<string, unknown>, area: string) => void;

const syncStore: Record<string, unknown> = {};
const localStore: Record<string, unknown> = {};
const changeListeners: ChangeListener[] = [];

(globalThis as unknown as { chrome: unknown }).chrome = {
  storage: {
    sync: {
      get: async () => ({ ...syncStore }),
      set: async (obj: Record<string, unknown>) => {
        Object.assign(syncStore, obj);
      },
    },
    local: {
      get: async (keys?: string[]) => {
        if (!keys) return { ...localStore };
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (k in localStore) out[k] = localStore[k];
        }
        return out;
      },
      set: async (obj: Record<string, unknown>) => {
        Object.assign(localStore, obj);
      },
    },
    onChanged: {
      addListener: (fn: ChangeListener) => {
        changeListeners.push(fn);
      },
    },
  },
};

const { DEFAULT_CONFIG, getConfig, saveConfig } = await import('../src/config');

function clearObj(obj: Record<string, unknown>): void {
  for (const key of Object.keys(obj)) delete obj[key];
}

describe('config 存储隔离与预设约束回归测试', () => {
  beforeEach(() => {
    clearObj(syncStore);
    clearObj(localStore);
    for (const fn of changeListeners) fn({}, 'sync');
  });

  test('saveConfig 仅把 API Key 存进本机 local，绝不写入 sync', async () => {
    await saveConfig({
      ...DEFAULT_CONFIG,
      active: 'custom',
      custom: {
        ...DEFAULT_CONFIG.custom,
        endpoint: 'https://example.com/v1/chat/completions',
        apiKey: 'sk-secret-key',
      },
    });

    expect(localStore.customApiKey).toBe('sk-secret-key');
    expect((syncStore.custom as Record<string, unknown>).apiKey).toBeUndefined();

    const loaded = await getConfig();
    expect(loaded.custom.apiKey).toBe('sk-secret-key');
    expect(loaded.custom.endpoint).toBe('https://example.com/v1/chat/completions');
  });

  test('local 存储变化也会使模块缓存失效', async () => {
    await saveConfig({
      ...DEFAULT_CONFIG,
      custom: { ...DEFAULT_CONFIG.custom, apiKey: 'key-1' },
    });
    expect((await getConfig()).custom.apiKey).toBe('key-1');

    localStore.customApiKey = 'key-2';
    for (const fn of changeListeners) fn({ customApiKey: { newValue: 'key-2' } }, 'local');

    expect((await getConfig()).custom.apiKey).toBe('key-2');
  });

  test('默认参数与思考预设不包含 temperature / max_tokens 且 JSON 均合法', () => {
    const def = JSON.parse(DEFAULT_CONFIG.custom.extraParams) as Record<string, unknown>;
    expect('temperature' in def).toBe(false);
    expect('max_tokens' in def).toBe(false);
    expect(def.chat_template_kwargs).toEqual({ enable_thinking: false });

    for (const preset of PARAM_PRESETS) {
      if (!preset.value) continue;
      const parsed = JSON.parse(preset.value) as Record<string, unknown>;
      expect(typeof parsed).toBe('object');
      expect(Array.isArray(parsed)).toBe(false);
      expect('temperature' in parsed).toBe(false);
      expect('max_tokens' in parsed).toBe(false);
    }
  });

  test('所有提示词预设都包含 {source_text} 和 {target_lang}', () => {
    for (const preset of PROMPT_PRESETS) {
      expect(preset.userTemplate).toContain('{source_text}');
      expect(preset.userTemplate).toContain('{target_lang}');
    }
  });
});
