import { beforeEach, describe, expect, test } from 'bun:test';
import { translateViaLlm } from '../src/translate/llm';
import type { CustomBackendFields } from '../src/config';

interface CapturedMessage {
  type: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

let captured: CapturedMessage | null = null;
let mockResponse: unknown = null;

(globalThis as unknown as { chrome: unknown }).chrome = {
  runtime: {
    sendMessage: async (msg: CapturedMessage) => {
      captured = msg;
      return mockResponse;
    },
  },
};

const baseConfig: CustomBackendFields = {
  endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
  apiKey: '',
  model: '',
  system: '',
  promptTemplate: '请翻译为{target_lang}：\n\n{source_text}',
  extraParams: '{"chat_template_kwargs": {"enable_thinking": false}}',
};

describe('translateViaLlm 回归测试', () => {
  beforeEach(() => {
    captured = null;
    mockResponse = {
      ok: true,
      status: 200,
      data: { choices: [{ message: { content: '  你好世界  ' } }] },
    };
  });

  test('端点为空时在发送请求前即明确报错', async () => {
    await expect(
      translateViaLlm('Hello', 'zh-Hans', { ...baseConfig, endpoint: '   ' }),
    ).rejects.toThrow('尚未配置端点地址');
    expect(captured).toBeNull();
  });

  test('extraParams 非 JSON 对象（如数组）时拒绝请求', async () => {
    await expect(
      translateViaLlm('Hello', 'zh-Hans', { ...baseConfig, extraParams: '[1, 2]' }),
    ).rejects.toThrow('必须是 JSON 对象');
    expect(captured).toBeNull();
  });

  test('extraParams 无法覆盖核心字段 stream: false 与 messages', async () => {
    const out = await translateViaLlm('Hello', 'zh-Hans', {
      ...baseConfig,
      extraParams: '{"stream": true, "messages": [], "reasoning_effort": "low"}',
    });

    expect(out).toBe('你好世界');
    const body = JSON.parse(captured!.body) as Record<string, unknown>;
    expect(body.stream).toBe(false);
    expect(body.reasoning_effort).toBe('low');
    expect(Array.isArray(body.messages)).toBe(true);
    expect((body.messages as Array<unknown>).length).toBe(1);
  });

  test('model 留空时不发送 model 字段（防止 mlx_lm.server 404）', async () => {
    await translateViaLlm('Hello', 'zh-Hans', { ...baseConfig, model: '   ' });
    const body = JSON.parse(captured!.body) as Record<string, unknown>;
    expect('model' in body).toBe(false);
  });

  test('非空 system 与 user 均正确替换占位符', async () => {
    await translateViaLlm('Hello', 'zh-Hans', {
      ...baseConfig,
      system: '目标是{target_lang}',
      model: 'gpt-6.2-astra',
      apiKey: 'sk-test',
    });

    const body = JSON.parse(captured!.body) as {
      model: string;
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.model).toBe('gpt-6.2-astra');
    expect(captured!.headers.Authorization).toBe('Bearer sk-test');
    expect(body.messages).toEqual([
      { role: 'system', content: '目标是中文' },
      { role: 'user', content: '请翻译为中文：\n\nHello' },
    ]);
  });

  test('后台无响应（sendMessage 返回 undefined）时给出可读中文错误', async () => {
    mockResponse = undefined;
    await expect(translateViaLlm('Hello', 'zh-Hans', baseConfig)).rejects.toThrow('后台服务无响应');
  });
});
