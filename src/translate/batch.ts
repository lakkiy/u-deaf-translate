export function buildBatchPrompt(
  items: readonly string[],
  contextBefore: readonly string[] = [],
): string {
  const parts: string[] = [];
  if (contextBefore.length > 0) {
    parts.push('前文参考（仅作语境，不要翻译输出）：');
    for (const line of contextBefore) {
      parts.push(`- ${line}`);
    }
    parts.push('');
  }
  parts.push('待翻译字幕：');
  for (let i = 0; i < items.length; i++) {
    parts.push(`[${i + 1}] ${items[i]}`);
  }
  return parts.join('\n');
}

export function buildNumberedItemsPrompt(items: readonly string[]): string {
  const lines: string[] = [];
  for (let i = 0; i < items.length; i++) {
    lines.push(`[${i + 1}] ${items[i]}`);
  }
  return lines.join('\n');
}

export function parseBatchTranslation(rawOutput: string, expectedCount: number): string[] | null {
  if (expectedCount <= 0) return [];
  const cleaned = rawOutput
    .trim()
    .replace(/^```[a-zA-Z0-9_-]*\s*\n?/, '')
    .replace(/\n?```\s*$/, '')
    .trim();
  if (!cleaned) return null;

  const map = new Map<number, string>();
  let currentId: number | null = null;
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^[\[【](\d+)[\]】]\s*[:：]?\s*(.*)$/.exec(line);
    if (match) {
      const id = Number.parseInt(match[1]!, 10);
      if (!Number.isFinite(id) || id < 1 || id > expectedCount || map.has(id)) {
        return null;
      }
      currentId = id;
      map.set(id, (match[2] ?? '').trim());
    } else if (currentId !== null) {
      const prev = map.get(currentId) ?? '';
      map.set(currentId, prev ? `${prev} ${line}` : line);
    } else {
      return null;
    }
  }

  if (map.size !== expectedCount) return null;
  const result: string[] = [];
  for (let i = 1; i <= expectedCount; i++) {
    const text = map.get(i)?.trim();
    if (!text) return null;
    result.push(text);
  }
  return result;
}
