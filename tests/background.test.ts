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

(globalThis as unknown as { chrome: unknown }).chrome = {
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
});
