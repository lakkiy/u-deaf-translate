import { beforeEach, describe, expect, test } from 'bun:test';

type MessageListener = (
  message: Record<string, unknown>,
  sender: unknown,
  sendResponse: (resp: Record<string, unknown>) => void,
) => boolean | undefined;

let installedHandler: (() => void) | null = null;
let messageHandler: MessageListener | null = null;
const createdMenus: Array<Record<string, unknown>> = [];
let removeAllCount = 0;
const localStore = new Map<string, unknown>();

(globalThis as unknown as { chrome: unknown }).chrome = {
  storage: {
    local: {
      get: async (keys: string[]) => {
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (localStore.has(k)) out[k] = localStore.get(k);
        }
        return out;
      },
      set: async (items: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(items)) localStore.set(k, structuredClone(v));
      },
      remove: async (keys: string[]) => {
        for (const k of keys) localStore.delete(k);
      },
    },
  },
  runtime: {
    onInstalled: {
      addListener: (fn: () => void) => {
        installedHandler = fn;
      },
    },
    onMessage: {
      addListener: (fn: MessageListener) => {
        messageHandler = fn;
      },
    },
  },
  contextMenus: {
    removeAll: (cb: () => void) => {
      removeAllCount++;
      createdMenus.length = 0;
      cb();
    },
    create: (item: Record<string, unknown>) => {
      createdMenus.push(item);
    },
    onClicked: {
      addListener: () => {},
    },
  },
  tabs: {
    sendMessage: async () => {},
  },
};

await import('../src/background');

function dispatchLlmFetch(message: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const keepOpen = messageHandler!(message, {}, resolve);
    expect(keepOpen).toBe(true);
  });
}

describe('background service worker 回归测试', () => {
  beforeEach(() => {
    removeAllCount = 0;
    createdMenus.length = 0;
    localStore.clear();
  });

  test('onInstalled 先 removeAll 再重建右键菜单，防重复 ID 报错', () => {
    installedHandler!();
    expect(removeAllCount).toBe(1);
    expect(createdMenus.map((m) => m.id)).toEqual([
      'tnyl-translate-page',
      'tnyl-translate-selection',
    ]);
  });

  test('tnyl:llm-fetch 拒绝非 http/https 协议，不发出 fetch', async () => {
    let fetchCalled = false;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response('{}');
    }) as unknown as typeof fetch;

    try {
      const resp = await dispatchLlmFetch({
        type: 'tnyl:llm-fetch',
        url: 'file:///etc/passwd',
        headers: {},
        body: '{}',
      });
      expect(resp.ok).toBe(false);
      expect(String(resp.error)).toContain('http://');
      expect(fetchCalled).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('tnyl:llm-fetch 成功响应后自动累计 Token 用量，tnyl:record-cache-hit 累计缓存命中', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '你好' } }],
          usage: {
            prompt_tokens: 320,
            completion_tokens: 80,
            prompt_tokens_details: { cached_tokens: 160 },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch;

    try {
      const resp = await dispatchLlmFetch({
        type: 'tnyl:llm-fetch',
        url: 'http://127.0.0.1:8080/v1/chat/completions',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(resp.ok).toBe(true);

      messageHandler!({ type: 'tnyl:record-cache-hit', count: 3 }, {}, () => {});
      await new Promise((r) => setTimeout(r, 20));

      const usage = localStore.get('tnyl_llm_usage') as {
        totals: {
          requests: number;
          promptTokens: number;
          completionTokens: number;
          cachedTokens: number;
          cacheHits: number;
        };
      };
      expect(usage.totals).toEqual({
        requests: 1,
        promptTokens: 320,
        completionTokens: 80,
        cachedTokens: 160,
        cacheHits: 3,
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
