import type { CustomBackendFields } from '../config';

export const TEXT_CACHE_KEY = 'tnyl_cache_text';
export const YT_CACHE_INDEX_KEY = 'tnyl_cache_yt_index';
export const YT_CACHE_PREFIX = 'tnyl_cache_yt_';

export const MAX_TEXT_CACHE_ENTRIES = 500;
export const MAX_YT_CACHE_VIDEOS = 20;
export const MAX_YT_CUES_PER_VIDEO = 2000;

interface CachedTextEntry {
  t: string;
  at: number;
}

interface TextCacheStore {
  entries: Record<string, CachedTextEntry>;
}

interface YouTubeVideoCache {
  scope: string;
  at: number;
  cues: Record<string, string[]>;
}

interface YouTubeCacheIndex {
  order: string[];
}

export interface CacheStats {
  textCount: number;
  videoCount: number;
  videoCueCount: number;
  bytesUsed: number;
}

// 双路 32 位 FNV-1a 哈希 + 长度，无外部依赖且碰撞概率极低
export function hashString(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}_${input.length.toString(36)}`;
}

export function buildTextCacheKey(
  custom: CustomBackendFields,
  targetLanguage: string,
  text: string,
): string {
  return hashString(
    [
      custom.endpoint.trim(),
      custom.model.trim(),
      custom.system,
      custom.promptTemplate,
      targetLanguage,
      text,
    ].join('\u0000'),
  );
}

export function buildYouTubeCacheScope(
  custom: CustomBackendFields,
  targetLanguage: string,
  trackLang: string,
): string {
  return hashString(
    [custom.endpoint.trim(), custom.model.trim(), targetLanguage, trackLang].join('\u0000'),
  );
}

function getLocalStorage(): chrome.storage.LocalStorageArea | null {
  return typeof chrome !== 'undefined' && chrome.storage?.local ? chrome.storage.local : null;
}

function normalizeTextStore(raw: unknown): TextCacheStore {
  if (typeof raw !== 'object' || raw === null) return { entries: {} };
  const rawEntries = (raw as Partial<TextCacheStore>).entries;
  if (typeof rawEntries !== 'object' || rawEntries === null) return { entries: {} };
  const entries: Record<string, CachedTextEntry> = {};
  for (const [k, v] of Object.entries(rawEntries)) {
    if (typeof v === 'object' && v !== null && typeof v.t === 'string') {
      entries[k] = { t: v.t, at: typeof v.at === 'number' ? v.at : 0 };
    }
  }
  return { entries };
}

function evictTextEntries(
  entries: Record<string, CachedTextEntry>,
  limit = MAX_TEXT_CACHE_ENTRIES,
): Record<string, CachedTextEntry> {
  const keys = Object.keys(entries);
  if (keys.length <= limit) return entries;
  keys.sort((a, b) => (entries[b]?.at ?? 0) - (entries[a]?.at ?? 0));
  const kept: Record<string, CachedTextEntry> = {};
  for (const k of keys.slice(0, limit)) {
    kept[k] = entries[k]!;
  }
  return kept;
}

let textWriteChain: Promise<void> = Promise.resolve();

export async function getCachedTexts(keys: readonly string[]): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (keys.length === 0) return result;
  const storage = getLocalStorage();
  if (!storage) return result;

  try {
    const raw = await storage.get([TEXT_CACHE_KEY]);
    const store = normalizeTextStore(raw[TEXT_CACHE_KEY]);
    for (const key of keys) {
      const hit = store.entries[key];
      if (hit) result.set(key, hit.t);
    }
  } catch (err) {
    console.warn('[叫你翻译你聋吗] 读取文本缓存失败:', err);
  }
  return result;
}

export async function getCachedText(key: string): Promise<string | null> {
  const hits = await getCachedTexts([key]);
  return hits.get(key) ?? null;
}

export function setCachedTexts(
  items: ReadonlyArray<{ key: string; text: string }>,
  nowMs: number = Date.now(),
): Promise<void> {
  if (items.length === 0) return Promise.resolve();
  const storage = getLocalStorage();
  if (!storage) return Promise.resolve();

  textWriteChain = textWriteChain
    .then(async () => {
      const raw = await storage.get([TEXT_CACHE_KEY]);
      const store = normalizeTextStore(raw[TEXT_CACHE_KEY]);
      for (const item of items) {
        store.entries[item.key] = { t: item.text, at: nowMs };
      }
      store.entries = evictTextEntries(store.entries);
      await storage.set({ [TEXT_CACHE_KEY]: store });
    })
    .catch((err) => {
      console.warn('[叫你翻译你聋吗] 写入文本缓存失败:', err);
    });
  return textWriteChain;
}

let ytWriteChain: Promise<void> = Promise.resolve();

function ytVideoKey(videoId: string): string {
  return `${YT_CACHE_PREFIX}${videoId}`;
}

export async function loadYouTubeVideoCache(
  videoId: string,
  scope: string,
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  const storage = getLocalStorage();
  if (!storage || !videoId) return result;

  try {
    const key = ytVideoKey(videoId);
    const raw = await storage.get([key]);
    const rec = raw[key] as Partial<YouTubeVideoCache> | undefined;
    if (!rec || rec.scope !== scope || typeof rec.cues !== 'object' || rec.cues === null) {
      return result;
    }
    for (const [cueHash, segs] of Object.entries(rec.cues)) {
      if (Array.isArray(segs) && segs.every((s) => typeof s === 'string')) {
        result.set(cueHash, segs);
      }
    }
  } catch (err) {
    console.warn('[叫你翻译你聋吗] 读取字幕缓存失败:', err);
  }
  return result;
}

export function saveYouTubeVideoCues(
  videoId: string,
  scope: string,
  entries: ReadonlyArray<{ cueText: string; segments: string[] }>,
  nowMs: number = Date.now(),
): Promise<void> {
  if (!videoId || entries.length === 0) return Promise.resolve();
  const storage = getLocalStorage();
  if (!storage) return Promise.resolve();

  ytWriteChain = ytWriteChain
    .then(async () => {
      const key = ytVideoKey(videoId);
      const raw = await storage.get([key, YT_CACHE_INDEX_KEY]);
      const prev = raw[key] as Partial<YouTubeVideoCache> | undefined;
      const cues: Record<string, string[]> =
        prev && prev.scope === scope && typeof prev.cues === 'object' && prev.cues !== null
          ? { ...prev.cues }
          : {};

      for (const entry of entries) {
        cues[hashString(entry.cueText)] = entry.segments;
      }

      const cueKeys = Object.keys(cues);
      if (cueKeys.length > MAX_YT_CUES_PER_VIDEO) {
        for (const dropKey of cueKeys.slice(0, cueKeys.length - MAX_YT_CUES_PER_VIDEO)) {
          delete cues[dropKey];
        }
      }

      const prevIndex = raw[YT_CACHE_INDEX_KEY] as Partial<YouTubeCacheIndex> | undefined;
      const order = Array.isArray(prevIndex?.order)
        ? prevIndex.order.filter((id): id is string => typeof id === 'string' && id !== videoId)
        : [];
      order.push(videoId);

      const toRemove: string[] = [];
      while (order.length > MAX_YT_CACHE_VIDEOS) {
        const evicted = order.shift();
        if (evicted) toRemove.push(ytVideoKey(evicted));
      }

      const videoRecord: YouTubeVideoCache = { scope, at: nowMs, cues };
      await storage.set({
        [key]: videoRecord,
        [YT_CACHE_INDEX_KEY]: { order },
      });
      if (toRemove.length > 0) {
        await storage.remove(toRemove);
      }
    })
    .catch((err) => {
      console.warn('[叫你翻译你聋吗] 写入字幕缓存失败:', err);
    });
  return ytWriteChain;
}

export async function getCacheStats(): Promise<CacheStats> {
  const storage = getLocalStorage();
  if (!storage) return { textCount: 0, videoCount: 0, videoCueCount: 0, bytesUsed: 0 };

  const all = await storage.get(null);
  let textCount = 0;
  let videoCount = 0;
  let videoCueCount = 0;
  let bytesUsed = 0;

  const measure = (key: string, value: unknown): void => {
    try {
      bytesUsed += new TextEncoder().encode(key + JSON.stringify(value)).byteLength;
    } catch {
      // ignore unserializable
    }
  };

  if (TEXT_CACHE_KEY in all) {
    const store = normalizeTextStore(all[TEXT_CACHE_KEY]);
    textCount = Object.keys(store.entries).length;
    measure(TEXT_CACHE_KEY, all[TEXT_CACHE_KEY]);
  }
  if (YT_CACHE_INDEX_KEY in all) {
    measure(YT_CACHE_INDEX_KEY, all[YT_CACHE_INDEX_KEY]);
  }
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(YT_CACHE_PREFIX)) continue;
    const rec = value as Partial<YouTubeVideoCache> | undefined;
    if (rec && typeof rec.cues === 'object' && rec.cues !== null) {
      videoCount++;
      videoCueCount += Object.keys(rec.cues).length;
      measure(key, value);
    }
  }

  return { textCount, videoCount, videoCueCount, bytesUsed };
}

export async function clearTranslationCache(): Promise<void> {
  const storage = getLocalStorage();
  if (!storage) return;
  const all = await storage.get(null);
  const keys = Object.keys(all).filter(
    (k) => k === TEXT_CACHE_KEY || k === YT_CACHE_INDEX_KEY || k.startsWith(YT_CACHE_PREFIX),
  );
  if (keys.length > 0) {
    await storage.remove(keys);
  }
}
