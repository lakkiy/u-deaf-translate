import type { CacheStats } from '../translate/cache';
import { type DailyUsage, localDateKey, type UsageData } from '../translate/usage';

export const CHART_DAYS = 14;

export interface ChartDayPoint {
  date: string;
  shortLabel: string;
  requests: number;
  prompt: number;
  cachedPrompt: number;
  completion: number;
  totalTokens: number;
  cacheHits: number;
}

export function formatCompactNumber(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(Math.round(n));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function niceAxisMax(maxVal: number): number {
  if (maxVal <= 0) return 1000;
  const exp = Math.floor(Math.log10(maxVal));
  const base = Math.pow(10, exp);
  const ratio = maxVal / base;
  const step = ratio <= 1 ? 1 : ratio <= 2 ? 2 : ratio <= 5 ? 5 : 10;
  return step * base;
}

export function buildChartDays(
  daily: readonly DailyUsage[],
  days = CHART_DAYS,
  now: Date = new Date(),
): ChartDayPoint[] {
  const byDate = new Map<string, DailyUsage>();
  for (const item of daily) {
    byDate.set(item.date, item);
  }

  const out: ChartDayPoint[] = [];
  for (let offset = days - 1; offset >= 0; offset--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
    const key = localDateKey(d);
    const rec = byDate.get(key);
    const prompt = rec?.promptTokens ?? 0;
    const cached = Math.min(prompt, rec?.cachedTokens ?? 0);
    const completion = rec?.completionTokens ?? 0;
    out.push({
      date: key,
      shortLabel: `${d.getMonth() + 1}/${d.getDate()}`,
      requests: rec?.requests ?? 0,
      prompt,
      cachedPrompt: cached,
      completion,
      totalTokens: prompt + completion,
      cacheHits: rec?.cacheHits ?? 0,
    });
  }
  return out;
}

function formatDayDetail(day: ChartDayPoint): string {
  if (day.totalTokens === 0 && day.requests === 0 && day.cacheHits === 0) {
    return `${day.date} · 无用量记录`;
  }
  const total = day.totalTokens.toLocaleString('en-US');
  const prompt = day.prompt.toLocaleString('en-US');
  const cached = day.cachedPrompt.toLocaleString('en-US');
  const completion = day.completion.toLocaleString('en-US');
  const cachePart = day.cachedPrompt > 0 ? `（含缓存 ${cached}）` : '';
  const hitPart = day.cacheHits > 0 ? ` · 本地缓存命中 ${day.cacheHits}` : '';
  return `${day.date} · 共 ${total} tokens（输入 ${prompt}${cachePart} · 输出 ${completion} · ${day.requests} 次请求${hitPart}）`;
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const node = doc.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

function buildPolylinePath(coords: ReadonlyArray<{ x: number; y: number }>): string {
  return coords
    .map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
    .join(' ');
}

export function renderUsageChartSvg(
  container: HTMLElement,
  detailEl: HTMLElement,
  points: readonly ChartDayPoint[],
): void {
  const doc = container.ownerDocument;
  const width = 640;
  const height = 196;
  const padLeft = 44;
  const padRight = 20;
  const padTop = 14;
  const padBottom = 26;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const baseY = padTop + plotH;

  const maxSeriesVal = points.reduce(
    (m, p) => Math.max(m, p.prompt, p.cachedPrompt, p.completion),
    0,
  );
  const yMax = niceAxisMax(maxSeriesVal);
  const hasAnyData = maxSeriesVal > 0;

  const svg = svgEl(doc, 'svg', {
    viewBox: `0 0 ${width} ${height}`,
    class: 'usage-svg',
    role: 'img',
    'aria-label': `近 ${points.length} 天自定义 LLM Token 用量折线图`,
  });

  // 水平网格线 + Y 轴刻度
  const tickValues = [0, yMax / 2, yMax];
  for (const tick of tickValues) {
    const y = baseY - (tick / yMax) * plotH;
    svg.appendChild(
      svgEl(doc, 'line', {
        x1: padLeft,
        x2: width - padRight,
        y1: y.toFixed(1),
        y2: y.toFixed(1),
        class: tick === 0 ? 'chart-axis-line' : 'chart-grid-line',
      }),
    );
    const label = svgEl(doc, 'text', {
      x: padLeft - 8,
      y: (y + 3.5).toFixed(1),
      'text-anchor': 'end',
      class: 'chart-tick-label',
    });
    label.textContent = formatCompactNumber(tick);
    svg.appendChild(label);
  }

  const count = Math.max(1, points.length);
  const stepX = count > 1 ? plotW / (count - 1) : 0;
  const xAt = (i: number): number => (count > 1 ? padLeft + stepX * i : padLeft + plotW / 2);
  const yAt = (val: number): number => baseY - (Math.max(0, val) / yMax) * plotH;

  const promptCoords = points.map((p, i) => ({ x: xAt(i), y: yAt(p.prompt) }));
  const cachedCoords = points.map((p, i) => ({ x: xAt(i), y: yAt(p.cachedPrompt) }));
  const completionCoords = points.map((p, i) => ({ x: xAt(i), y: yAt(p.completion) }));

  if (hasAnyData && points.length > 0) {
    // 输入折线下方的浅色填充区域
    const first = promptCoords[0]!;
    const last = promptCoords[promptCoords.length - 1]!;
    const areaD = `${buildPolylinePath(promptCoords)} L${last.x.toFixed(1)} ${baseY.toFixed(1)} L${first.x.toFixed(1)} ${baseY.toFixed(1)} Z`;
    svg.appendChild(svgEl(doc, 'path', { d: areaD, class: 'chart-area-prompt' }));

    svg.appendChild(
      svgEl(doc, 'path', {
        d: buildPolylinePath(promptCoords),
        class: 'chart-line chart-line-prompt',
      }),
    );
    svg.appendChild(
      svgEl(doc, 'path', {
        d: buildPolylinePath(cachedCoords),
        class: 'chart-line chart-line-cached',
      }),
    );
    svg.appendChild(
      svgEl(doc, 'path', {
        d: buildPolylinePath(completionCoords),
        class: 'chart-line chart-line-completion',
      }),
    );
  }

  const defaultHint = '悬停或聚焦日期查看每日明细';
  detailEl.textContent = defaultHint;

  const hitW = count > 1 ? stepX : plotW;
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    const cx = xAt(i);

    const group = svgEl(doc, 'g', {
      class: 'chart-col',
      tabindex: '0',
      'aria-label': formatDayDetail(p),
    });

    // 悬停/聚焦时的竖向参考线
    group.appendChild(
      svgEl(doc, 'line', {
        x1: cx.toFixed(1),
        x2: cx.toFixed(1),
        y1: padTop,
        y2: baseY,
        class: 'chart-crosshair',
      }),
    );

    // 透明交互热区
    group.appendChild(
      svgEl(doc, 'rect', {
        x: Math.max(padLeft - 6, cx - hitW / 2).toFixed(1),
        y: padTop,
        width: hitW.toFixed(1),
        height: plotH,
        class: 'chart-col-hit',
      }),
    );

    if (hasAnyData) {
      if (p.prompt > 0) {
        group.appendChild(
          svgEl(doc, 'circle', {
            cx: cx.toFixed(1),
            cy: promptCoords[i]!.y.toFixed(1),
            r: 3,
            class: 'chart-dot chart-dot-prompt',
          }),
        );
      }
      if (p.cachedPrompt > 0) {
        group.appendChild(
          svgEl(doc, 'circle', {
            cx: cx.toFixed(1),
            cy: cachedCoords[i]!.y.toFixed(1),
            r: 3,
            class: 'chart-dot chart-dot-cached',
          }),
        );
      }
      if (p.completion > 0) {
        group.appendChild(
          svgEl(doc, 'circle', {
            cx: cx.toFixed(1),
            cy: completionCoords[i]!.y.toFixed(1),
            r: 3,
            class: 'chart-dot chart-dot-completion',
          }),
        );
      }
    }

    const xLabel = svgEl(doc, 'text', {
      x: cx.toFixed(1),
      y: height - 7,
      'text-anchor': 'middle',
      class: 'chart-x-label',
    });
    xLabel.textContent = p.shortLabel;
    group.appendChild(xLabel);

    const titleEl = svgEl(doc, 'title', {});
    titleEl.textContent = formatDayDetail(p);
    group.appendChild(titleEl);

    const showDetail = (): void => {
      detailEl.textContent = formatDayDetail(p);
    };
    const resetDetail = (): void => {
      detailEl.textContent = defaultHint;
    };
    group.addEventListener('mouseenter', showDetail);
    group.addEventListener('focus', showDetail);
    group.addEventListener('mouseleave', resetDetail);
    group.addEventListener('blur', resetDetail);

    svg.appendChild(group);
  }

  if (!hasAnyData) {
    const emptyText = svgEl(doc, 'text', {
      x: (padLeft + plotW / 2).toFixed(1),
      y: (padTop + plotH / 2 + 4).toFixed(1),
      'text-anchor': 'middle',
      class: 'chart-empty-label',
    });
    emptyText.textContent = '暂无自定义 LLM 用量记录，使用自定义端点翻译后自动统计';
    svg.appendChild(emptyText);
  }

  container.replaceChildren(svg);
}

export function renderUsageAndCacheDashboard(
  doc: Document,
  usage: UsageData,
  cache: CacheStats,
  now: Date = new Date(),
): void {
  const byId = (id: string): HTMLElement | null => doc.getElementById(id);

  const todayKey = localDateKey(now);
  const today = usage.daily.find((d) => d.date === todayKey);
  const todayTokens = (today?.promptTokens ?? 0) + (today?.completionTokens ?? 0);
  const todayReq = today?.requests ?? 0;

  const totalTokens = usage.totals.promptTokens + usage.totals.completionTokens;
  const cacheRate =
    usage.totals.promptTokens > 0
      ? Math.round((usage.totals.cachedTokens / usage.totals.promptTokens) * 100)
      : 0;

  const setText = (id: string, text: string): void => {
    const node = byId(id);
    if (node) node.textContent = text;
  };

  setText('statTodayTokens', formatCompactNumber(todayTokens));
  setText('statTodaySub', `${todayReq} 次请求`);

  setText('statTotalTokens', formatCompactNumber(totalTokens));
  setText(
    'statTotalSub',
    `输入 ${formatCompactNumber(usage.totals.promptTokens)} · 输出 ${formatCompactNumber(usage.totals.completionTokens)}`,
  );

  setText('statCachedRate', usage.totals.promptTokens > 0 ? `${cacheRate}%` : '—');
  setText('statCachedSub', `命中 ${formatCompactNumber(usage.totals.cachedTokens)} tokens`);

  setText('statLocalCache', `${cache.textCount} 条 · ${cache.videoCount} 视频`);
  setText(
    'statLocalCacheSub',
    `命中 ${usage.totals.cacheHits} 次 · ${formatBytes(cache.bytesUsed)}`,
  );

  const chartBox = byId('usageChart');
  const detailEl = byId('usageChartDetail');
  if (chartBox && detailEl) {
    renderUsageChartSvg(chartBox, detailEl, buildChartDays(usage.daily, CHART_DAYS, now));
  }
}
