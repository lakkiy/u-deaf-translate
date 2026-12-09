export const USAGE_STORAGE_KEY = 'tnyl_llm_usage';
export const MAX_DAILY_DAYS = 30;

export interface TokenUsageDelta {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  cacheHits?: number;
}

export interface UsageTotals {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  cacheHits: number;
}

export interface DailyUsage extends UsageTotals {
  date: string; // YYYY-MM-DD (local time)
}

export interface UsageData {
  totals: UsageTotals;
  daily: DailyUsage[];
}

export function emptyUsageData(): UsageData {
  return {
    totals: {
      requests: 0,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      cacheHits: 0,
    },
    daily: [],
  };
}

function toNonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

export function localDateKey(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function extractUsageFromResponse(data: unknown): TokenUsageDelta {
  const usage =
    typeof data === 'object' && data !== null
      ? (data as { usage?: Record<string, unknown> }).usage
      : undefined;

  const promptTokens = toNonNegInt(usage?.prompt_tokens);
  const completionTokens = toNonNegInt(usage?.completion_tokens);

  const details =
    typeof usage?.prompt_tokens_details === 'object' && usage.prompt_tokens_details !== null
      ? (usage.prompt_tokens_details as Record<string, unknown>)
      : undefined;
  const rawCached =
    details?.cached_tokens ??
    usage?.prompt_cache_hit_tokens ??
    usage?.cache_read_input_tokens;
  const cachedTokens = Math.min(promptTokens, toNonNegInt(rawCached));

  return {
    requests: 1,
    promptTokens,
    completionTokens,
    cachedTokens,
  };
}

function normalizeUsageData(raw: unknown): UsageData {
  if (typeof raw !== 'object' || raw === null) return emptyUsageData();
  const obj = raw as Partial<UsageData>;
  const rawTotals = obj.totals;
  const totals: UsageTotals = {
    requests: toNonNegInt(rawTotals?.requests),
    promptTokens: toNonNegInt(rawTotals?.promptTokens),
    completionTokens: toNonNegInt(rawTotals?.completionTokens),
    cachedTokens: toNonNegInt(rawTotals?.cachedTokens),
    cacheHits: toNonNegInt(rawTotals?.cacheHits),
  };
  const daily: DailyUsage[] = Array.isArray(obj.daily)
    ? obj.daily
        .filter(
          (item): item is DailyUsage =>
            typeof item === 'object' &&
            item !== null &&
            typeof item.date === 'string' &&
            /^\d{4}-\d{2}-\d{2}$/.test(item.date),
        )
        .map((item) => ({
          date: item.date,
          requests: toNonNegInt(item.requests),
          promptTokens: toNonNegInt(item.promptTokens),
          completionTokens: toNonNegInt(item.completionTokens),
          cachedTokens: toNonNegInt(item.cachedTokens),
          cacheHits: toNonNegInt(item.cacheHits),
        }))
    : [];
  daily.sort((a, b) => a.date.localeCompare(b.date));
  return {
    totals,
    daily: daily.slice(-MAX_DAILY_DAYS),
  };
}

export function applyUsageDelta(
  current: UsageData,
  delta: TokenUsageDelta,
  dateKey: string,
): UsageData {
  const req = toNonNegInt(delta.requests);
  const prompt = toNonNegInt(delta.promptTokens);
  const completion = toNonNegInt(delta.completionTokens);
  const cached = Math.min(prompt, toNonNegInt(delta.cachedTokens));
  const cacheHits = toNonNegInt(delta.cacheHits);

  if (req === 0 && prompt === 0 && completion === 0 && cached === 0 && cacheHits === 0) {
    return current;
  }

  const totals: UsageTotals = {
    requests: current.totals.requests + req,
    promptTokens: current.totals.promptTokens + prompt,
    completionTokens: current.totals.completionTokens + completion,
    cachedTokens: current.totals.cachedTokens + cached,
    cacheHits: current.totals.cacheHits + cacheHits,
  };

  const daily = current.daily.map((d) => ({ ...d }));
  const existing = daily.find((d) => d.date === dateKey);
  if (existing) {
    existing.requests += req;
    existing.promptTokens += prompt;
    existing.completionTokens += completion;
    existing.cachedTokens += cached;
    existing.cacheHits += cacheHits;
  } else {
    daily.push({
      date: dateKey,
      requests: req,
      promptTokens: prompt,
      completionTokens: completion,
      cachedTokens: cached,
      cacheHits,
    });
    daily.sort((a, b) => a.date.localeCompare(b.date));
  }

  return {
    totals,
    daily: daily.slice(-MAX_DAILY_DAYS),
  };
}

function getLocalStorage(): chrome.storage.LocalStorageArea | null {
  return typeof chrome !== 'undefined' && chrome.storage?.local ? chrome.storage.local : null;
}

let writeChain: Promise<void> = Promise.resolve();

export async function getUsageData(): Promise<UsageData> {
  const storage = getLocalStorage();
  if (!storage) return emptyUsageData();
  const raw = await storage.get([USAGE_STORAGE_KEY]);
  return normalizeUsageData(raw[USAGE_STORAGE_KEY]);
}

export function recordUsage(delta: TokenUsageDelta, now: Date = new Date()): Promise<void> {
  const storage = getLocalStorage();
  if (!storage) return Promise.resolve();
  const dateKey = localDateKey(now);
  writeChain = writeChain
    .then(async () => {
      const current = await getUsageData();
      const next = applyUsageDelta(current, delta, dateKey);
      await storage.set({ [USAGE_STORAGE_KEY]: next });
    })
    .catch((err) => {
      console.warn('[叫你翻译你聋吗] 记录用量失败:', err);
    });
  return writeChain;
}

export function clearUsageData(): Promise<void> {
  const storage = getLocalStorage();
  if (!storage) return Promise.resolve();
  writeChain = writeChain
    .then(async () => {
      await storage.remove([USAGE_STORAGE_KEY]);
    })
    .catch((err) => {
      console.warn('[叫你翻译你聋吗] 重置用量失败:', err);
    });
  return writeChain;
}

export function notifyCacheHit(count = 1): void {
  if (count <= 0) return;
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return;
  void Promise.resolve(
    chrome.runtime.sendMessage({ type: 'tnyl:record-cache-hit', count }),
  ).catch(() => {});
}
