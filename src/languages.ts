const LANGUAGE_NAMES: Record<string, string> = {
  zh: '中文',
  en: '英语',
  fr: '法语',
  pt: '葡萄牙语',
  es: '西班牙语',
  ja: '日语',
  tr: '土耳其语',
  ru: '俄语',
  ar: '阿拉伯语',
  ko: '韩语',
  th: '泰语',
  it: '意大利语',
  de: '德语',
  vi: '越南语',
  ms: '马来语',
  id: '印尼语',
  tl: '菲律宾语',
  hi: '印地语',
  'zh-Hant': '繁体中文',
  pl: '波兰语',
  cs: '捷克语',
  nl: '荷兰语',
  km: '高棉语',
  my: '缅甸语',
  fa: '波斯语',
  gu: '古吉拉特语',
  ur: '乌尔都语',
  te: '泰卢固语',
  mr: '马拉地语',
  he: '希伯来语',
  bn: '孟加拉语',
  ta: '泰米尔语',
  uk: '乌克兰语',
  bo: '藏语',
  kk: '哈萨克语',
  mn: '蒙古语',
  ug: '维吾尔语',
  yue: '粤语',
};

export const TARGET_LANGUAGE_OPTIONS: ReadonlyArray<{ code: string; label: string }> = [
  { code: 'zh-Hans', label: '简体中文' },
  { code: 'zh-Hant', label: '繁體中文' },
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'fr', label: '法语' },
  { code: 'de', label: '德语' },
  { code: 'es', label: '西班牙语' },
  { code: 'ru', label: '俄语' },
  { code: 'it', label: '意大利语' },
  { code: 'pt', label: '葡萄牙语' },
  { code: 'vi', label: '越南语' },
  { code: 'th', label: '泰语' },
  { code: 'ar', label: '阿拉伯语' },
];

export const SOURCE_LANGUAGE_OPTIONS: ReadonlyArray<{ code: string; label: string }> = [
  { code: 'auto', label: '自动识别' },
  ...TARGET_LANGUAGE_OPTIONS,
];

export const COMMON_TARGET_CODES: ReadonlyArray<string> = ['zh-Hans', 'en', 'ja', 'ko', 'zh-Hant'];

export function getLanguageDisplayName(code: string): string {
  if (LANGUAGE_NAMES[code]) return LANGUAGE_NAMES[code];
  const primary = code.split('-')[0]?.toLowerCase();
  if (primary && LANGUAGE_NAMES[primary]) return LANGUAGE_NAMES[primary];
  try {
    return new Intl.DisplayNames(['zh-Hans'], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

export function sameLanguageFamily(a: string, b: string): boolean {
  return a.split('-')[0]?.toLowerCase() === b.split('-')[0]?.toLowerCase();
}

export function reverseTarget(primaryTarget: string): string {
  return sameLanguageFamily(primaryTarget, 'en') ? 'zh-Hans' : 'en';
}

export function pickTargetLanguage(
  sourceLanguage: string,
  primaryTarget: string,
  explicitSource = false,
): string {
  // 显式指定不同中文变体（如 zh-Hans ↔ zh-Hant）时直接尊重用户目标，不强行反转成英语
  if (explicitSource && sourceLanguage.toLowerCase() !== primaryTarget.toLowerCase()) {
    return primaryTarget;
  }
  return sameLanguageFamily(sourceLanguage, primaryTarget)
    ? reverseTarget(primaryTarget)
    : primaryTarget;
}
