import { describe, expect, test } from 'bun:test';
import { parseHTML } from 'linkedom';
import {
  applyUsageDelta,
  emptyUsageData,
  extractUsageFromResponse,
  localDateKey,
  MAX_DAILY_DAYS,
} from '../src/translate/usage';
import {
  buildChartDays,
  formatBytes,
  formatCompactNumber,
  niceAxisMax,
  renderUsageAndCacheDashboard,
} from '../src/options/usage-chart';
import { groupShortParagraphs } from '../src/content/page-translator';

describe('Token 用量提取与累计回归测试', () => {
  test('extractUsageFromResponse 兼容 OpenAI / DeepSeek / Anthropic 三种缓存字段', () => {
    expect(
      extractUsageFromResponse({
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 250,
          prompt_tokens_details: { cached_tokens: 600 },
        },
      }),
    ).toEqual({ requests: 1, promptTokens: 1000, completionTokens: 250, cachedTokens: 600 });

    expect(
      extractUsageFromResponse({
        usage: {
          prompt_tokens: 800,
          completion_tokens: 200,
          prompt_cache_hit_tokens: 500,
        },
      }),
    ).toEqual({ requests: 1, promptTokens: 800, completionTokens: 200, cachedTokens: 500 });

    expect(
      extractUsageFromResponse({
        usage: {
          prompt_tokens: 400,
          completion_tokens: 100,
          cache_read_input_tokens: 999, // 异常大于 prompt_tokens 时应夹紧到 promptTokens
        },
      }),
    ).toEqual({ requests: 1, promptTokens: 400, completionTokens: 100, cachedTokens: 400 });

    // 本地端点未返回 usage 时只记请求次数，不伪造 token
    expect(extractUsageFromResponse({ choices: [{ message: { content: 'ok' } }] })).toEqual({
      requests: 1,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
    });
  });

  test('applyUsageDelta 正确按日累加并在超过 30 天时保留最近 30 天', () => {
    let data = emptyUsageData();
    for (let i = 0; i < MAX_DAILY_DAYS + 5; i++) {
      const d = new Date(2026, 0, 1 + i);
      data = applyUsageDelta(
        data,
        { requests: 1, promptTokens: 100, completionTokens: 50, cachedTokens: 40, cacheHits: 2 },
        localDateKey(d),
      );
    }

    expect(data.daily).toHaveLength(MAX_DAILY_DAYS);
    expect(data.totals).toEqual({
      requests: MAX_DAILY_DAYS + 5,
      promptTokens: (MAX_DAILY_DAYS + 5) * 100,
      completionTokens: (MAX_DAILY_DAYS + 5) * 50,
      cachedTokens: (MAX_DAILY_DAYS + 5) * 40,
      cacheHits: (MAX_DAILY_DAYS + 5) * 2,
    });
  });
});

describe('设置页用量图表与整页短段合批回归测试', () => {
  test('buildChartDays 补齐连续 14 天并拆分输入 / 前缀缓存 / 输出', () => {
    const now = new Date(2026, 11, 9);
    const points = buildChartDays(
      [
        {
          date: '2026-12-09',
          requests: 4,
          promptTokens: 1200,
          completionTokens: 300,
          cachedTokens: 500,
          cacheHits: 3,
        },
      ],
      14,
      now,
    );

    expect(points).toHaveLength(14);
    expect(points[0]!.date).toBe('2026-11-26');
    const today = points[13]!;
    expect(today.date).toBe('2026-12-09');
    expect(today.prompt).toBe(1200);
    expect(today.cachedPrompt).toBe(500);
    expect(today.completion).toBe(300);
    expect(today.totalTokens).toBe(1500);
  });

  test('renderUsageAndCacheDashboard 正确渲染 KPI 与 14 天多系列 SVG 折线图', () => {
    const { document } = parseHTML(`<!doctype html><html><body>
      <div id="statTodayTokens"></div><div id="statTodaySub"></div>
      <div id="statTotalTokens"></div><div id="statTotalSub"></div>
      <div id="statCachedRate"></div><div id="statCachedSub"></div>
      <div id="statLocalCache"></div><div id="statLocalCacheSub"></div>
      <div id="usageChartDetail"></div><div id="usageChart"></div>
    </body></html>`);

    const now = new Date(2026, 11, 9);
    const usage = applyUsageDelta(
      emptyUsageData(),
      { requests: 3, promptTokens: 2000, completionTokens: 500, cachedTokens: 1000, cacheHits: 7 },
      '2026-12-09',
    );

    renderUsageAndCacheDashboard(
      document,
      usage,
      { textCount: 12, videoCount: 2, videoCueCount: 40, bytesUsed: 4096 },
      now,
    );

    expect(document.getElementById('statTodayTokens')?.textContent).toBe('2.5k');
    expect(document.getElementById('statCachedRate')?.textContent).toBe('50%');
    expect(document.getElementById('statLocalCache')?.textContent).toBe('12 条 · 2 视频');
    expect(document.getElementById('statLocalCacheSub')?.textContent).toBe('命中 7 次 · 4.0 KB');

    const svg = document.querySelector('#usageChart svg');
    expect(svg).toBeTruthy();
    expect(svg?.querySelectorAll('.chart-col')).toHaveLength(14);
    expect(svg?.querySelectorAll('.chart-line-prompt')).toHaveLength(1);
    expect(svg?.querySelectorAll('.chart-line-cached')).toHaveLength(1);
    expect(svg?.querySelectorAll('.chart-line-completion')).toHaveLength(1);
    expect(svg?.querySelectorAll('.chart-dot-prompt')).toHaveLength(1);
    expect(svg?.querySelectorAll('.chart-dot-cached')).toHaveLength(1);
    expect(svg?.querySelectorAll('.chart-dot-completion')).toHaveLength(1);
    expect(svg?.querySelector('.chart-empty-label')).toBeNull();
  });

  test('formatCompactNumber / formatBytes / niceAxisMax 格式正确', () => {
    expect(formatCompactNumber(950)).toBe('950');
    expect(formatCompactNumber(1500)).toBe('1.5k');
    expect(formatCompactNumber(1_250_000)).toBe('1.3M');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(niceAxisMax(1300)).toBe(2000);
    expect(niceAxisMax(3400)).toBe(5000);
  });

  test('groupShortParagraphs 将相邻短段落合批，长段落独立成组不混入短批', () => {
    const longText = 'A'.repeat(300);
    const items = [
      { id: 1, text: 'Short one.' },
      { id: 2, text: 'Short two.' },
      { id: 3, text: longText },
      { id: 4, text: 'Short three.' },
      { id: 5, text: 'Short four.' },
    ];
    const groups = groupShortParagraphs(items);
    expect(groups.map((g) => g.map((x) => x.id))).toEqual([[1, 2], [3], [4, 5]]);
  });
});
