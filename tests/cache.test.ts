import { beforeEach, describe, expect, test } from 'bun:test';
import { DEFAULT_CONFIG } from '../src/config';
import {
  buildTextCacheKey,
  buildYouTubeCacheScope,
  clearTranslationCache,
  getCachedText,
  getCachedTexts,
  getCacheStats,
  hashString,
  loadYouTubeVideoCache,
  MAX_TEXT_CACHE_ENTRIES,
  MAX_YT_CACHE_VIDEOS,
  saveYouTubeVideoCues,
  setCachedTexts,
  YT_CACHE_PREFIX,
} from '../src/translate/cache';

const store = new Map<string, unknown>();

(globalThis as unknown as { chrome: unknown }).chrome = {
  storage: {
    local: {
      get: async (keys: string[] | null) => {
        if (keys === null) {
          return Object.fromEntries(store.entries());
        }
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (store.has(k)) out[k] = store.get(k);
        }
        return out;
      },
      set: async (items: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(items)) {
          store.set(k, structuredClone(v));
        }
      },
      remove: async (keys: string | string[]) => {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) store.delete(k);
      },
    },
  },
};

describe('本地持久化译文缓存回归测试', () => {
  beforeEach(() => {
    store.clear();
  });

  test('文本缓存 key 区分模型、端点、提示词与目标语言，切换配置不会串译文', () => {
    const base = DEFAULT_CONFIG.custom;
    const k1 = buildTextCacheKey(base, 'zh-Hans', 'Hello world');
    const k2 = buildTextCacheKey({ ...base, model: 'qwen-32b' }, 'zh-Hans', 'Hello world');
    const k3 = buildTextCacheKey(base, 'ja', 'Hello world');
    const k4 = buildTextCacheKey({ ...base, system: 'formal' }, 'zh-Hans', 'Hello world');

    expect(new Set([k1, k2, k3, k4]).size).toBe(4);
  });

  test('文本缓存支持读写与超过上限后的 LRU 淘汰', async () => {
    const batch = Array.from({ length: MAX_TEXT_CACHE_ENTRIES + 5 }, (_, i) => ({
      key: `k_${i}`,
      text: `译文_${i}`,
    }));

    // 先写入前 5 条（旧时间戳），再写入后 500 条（新时间戳）
    await setCachedTexts(batch.slice(0, 5), 1000);
    await setCachedTexts(batch.slice(5), 2000);

    expect(await getCachedText('k_0')).toBeNull();
    expect(await getCachedText('k_4')).toBeNull();
    expect(await getCachedText('k_5')).toBe('译文_5');
    expect(await getCachedText(`k_${MAX_TEXT_CACHE_ENTRIES + 4}`)).toBe(
      `译文_${MAX_TEXT_CACHE_ENTRIES + 4}`,
    );

    const hits = await getCachedTexts(['k_0', 'k_5', 'k_10']);
    expect(hits.size).toBe(2);
    expect(hits.get('k_5')).toBe('译文_5');
  });

  test('YouTube 视频缓存按 scope 隔离，并在超过 20 个视频时淘汰最旧视频', async () => {
    const scopeEnZh = buildYouTubeCacheScope(DEFAULT_CONFIG.custom, 'zh-Hans', 'en');
    const scopeEnJa = buildYouTubeCacheScope(DEFAULT_CONFIG.custom, 'ja', 'en');

    for (let i = 0; i < MAX_YT_CACHE_VIDEOS + 2; i++) {
      await saveYouTubeVideoCues(
        `vid_${i}`,
        scopeEnZh,
        [{ cueText: `Line ${i}`, segments: [`译文 ${i}`] }],
        1000 + i,
      );
    }

    // 最旧的 vid_0、vid_1 应被淘汰
    expect(store.has(`${YT_CACHE_PREFIX}vid_0`)).toBe(false);
    expect(store.has(`${YT_CACHE_PREFIX}vid_1`)).toBe(false);
    expect(store.has(`${YT_CACHE_PREFIX}vid_2`)).toBe(true);

    const latestId = `vid_${MAX_YT_CACHE_VIDEOS + 1}`;
    const hitMap = await loadYouTubeVideoCache(latestId, scopeEnZh);
    expect(hitMap.get(hashString(`Line ${MAX_YT_CACHE_VIDEOS + 1}`))).toEqual([
      `译文 ${MAX_YT_CACHE_VIDEOS + 1}`,
    ]);

    // 切换目标语言后 scope 不匹配，返回空 Map
    const missMap = await loadYouTubeVideoCache(latestId, scopeEnJa);
    expect(missMap.size).toBe(0);
  });

  test('getCacheStats 与 clearTranslationCache 正确统计并清空，不误删无关键', async () => {
    store.set('customApiKey', 'sk-keep-me');
    await setCachedTexts([{ key: 'a', text: '甲' }, { key: 'b', text: '乙' }], 1000);
    const scope = buildYouTubeCacheScope(DEFAULT_CONFIG.custom, 'zh-Hans', 'en');
    await saveYouTubeVideoCues('vidA', scope, [
      { cueText: 'One', segments: ['一'] },
      { cueText: 'Two', segments: ['二'] },
    ]);

    const stats = await getCacheStats();
    expect(stats.textCount).toBe(2);
    expect(stats.videoCount).toBe(1);
    expect(stats.videoCueCount).toBe(2);
    expect(stats.bytesUsed).toBeGreaterThan(0);

    await clearTranslationCache();

    const after = await getCacheStats();
    expect(after).toEqual({ textCount: 0, videoCount: 0, videoCueCount: 0, bytesUsed: 0 });
    expect(store.get('customApiKey')).toBe('sk-keep-me');
  });
});
