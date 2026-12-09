import { getConfig } from '../config';
import { pickTargetLanguage } from '../languages';
import { buildTextCacheKey, getCachedText, setCachedTexts } from './cache';
import { type DetectResult, detectLanguage, translateViaChrome } from './chrome';
import { translateViaLlm } from './llm';
import { notifyCacheHit } from './usage';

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

  if (cfg.active === 'chrome') {
    const translated = await translateViaChrome(text, sourceLanguage, targetLanguage);
    return { text: translated, targetLanguage };
  }

  const cacheKey = buildTextCacheKey(cfg.custom, targetLanguage, text);
  const cached = await getCachedText(cacheKey);
  if (cached !== null) {
    notifyCacheHit(1);
    return { text: cached, targetLanguage };
  }

  const translated = await translateViaLlm(text, targetLanguage, cfg.custom);
  void setCachedTexts([{ key: cacheKey, text: translated }]);
  return { text: translated, targetLanguage };
}
