import { getConfig } from '../config';
import { pickTargetLanguage } from '../languages';
import { type DetectResult, detectLanguage, translateViaChrome } from './chrome';
import { translateViaLlm } from './llm';

export interface TranslationResult {
  text: string;
  targetLanguage: string;
}

export async function resolveSourceLanguage(text: string): Promise<DetectResult> {
  const cfg = await getConfig();
  if (cfg.sourceLanguage && cfg.sourceLanguage !== 'auto') {
    return { language: cfg.sourceLanguage, uncertain: false };
  }
  return detectLanguage(text);
}

export async function translate(text: string, sourceLanguage: string): Promise<TranslationResult> {
  const cfg = await getConfig();
  const explicitSource = Boolean(cfg.sourceLanguage && cfg.sourceLanguage !== 'auto');
  const targetLanguage = pickTargetLanguage(sourceLanguage, cfg.targetLanguage, explicitSource);

  const translated =
    cfg.active === 'chrome'
      ? await translateViaChrome(text, sourceLanguage, targetLanguage)
      : await translateViaLlm(text, targetLanguage, cfg.custom);

  return { text: translated, targetLanguage };
}
