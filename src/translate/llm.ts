import type { CustomBackendFields } from '../config';
import { getLanguageDisplayName } from '../languages';

interface LlmFetchResponse {
  ok: boolean;
  status?: number;
  data?: unknown;
  error?: string;
}

function renderPrompt(template: string, targetLang: string, sourceText: string): string {
  return template
    .replaceAll('{target_lang}', targetLang)
    .replaceAll('{source_text}', sourceText);
}

export async function translateViaLlm(
  text: string,
  targetLanguage: string,
  config: CustomBackendFields,
): Promise<string> {
  const endpoint = config.endpoint.trim();
  if (!endpoint) throw new Error('尚未配置端点地址，请前往设置页填写');

  const apiKey = config.apiKey.trim();

  const targetName = getLanguageDisplayName(targetLanguage);
  const messages: Array<{ role: string; content: string }> = [];
  if (config.system.trim()) {
    messages.push({ role: 'system', content: renderPrompt(config.system, targetName, text) });
  }
  messages.push({ role: 'user', content: renderPrompt(config.promptTemplate, targetName, text) });

  let extra: Record<string, unknown> = {};
  if (config.extraParams.trim()) {
    try {
      const parsed: unknown = JSON.parse(config.extraParams);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('必须是 JSON 对象（{...}）');
      }
      extra = parsed as Record<string, unknown>;
    } catch (err) {
      throw new Error(
        `额外参数不是合法 JSON：${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }

  // 核心字段放后面，避免 extraParams 误覆盖 stream: false 或 messages
  const bodyObj: Record<string, unknown> = {
    ...extra,
    messages,
    stream: false,
  };
  if (config.model.trim()) {
    bodyObj.model = config.model.trim();
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const resp = (await chrome.runtime.sendMessage({
    type: 'tnyl:llm-fetch',
    url: endpoint,
    headers,
    body: JSON.stringify(bodyObj),
  })) as LlmFetchResponse | undefined;

  if (!resp?.ok) {
    const detail = resp?.error ?? (resp?.status ? `HTTP ${resp.status}` : '后台服务无响应');
    console.error('[叫你翻译你聋吗] LLM 后端请求失败:', detail);
    throw new Error(`LLM 后端请求失败：${detail}`);
  }

  const data = resp.data as { choices?: Array<{ message?: { content?: string } }> } | undefined;
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    console.error('[叫你翻译你聋吗] LLM 响应缺少 choices[0].message.content:', data);
    throw new Error('LLM 返回空内容（响应结构与 OpenAI chat completions 不一致？）');
  }
  return content.trim();
}
