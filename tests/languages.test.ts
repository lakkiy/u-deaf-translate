import { describe, expect, test } from 'bun:test';
import {
  getLanguageDisplayName,
  pickTargetLanguage,
  reverseTarget,
  sameLanguageFamily,
} from '../src/languages';

describe('languages 回归测试', () => {
  test('sameLanguageFamily 大小写不敏感', () => {
    expect(sameLanguageFamily('zh-Hans', 'ZH-cn')).toBe(true);
    expect(sameLanguageFamily('EN-us', 'en')).toBe(true);
    expect(sameLanguageFamily('ja', 'zh')).toBe(false);
  });

  test('显式指定繁简互译时尊重目标语言，不强行反转成英语', () => {
    expect(pickTargetLanguage('zh-Hans', 'zh-Hant', true)).toBe('zh-Hant');
    expect(pickTargetLanguage('zh-Hant', 'zh-Hans', true)).toBe('zh-Hans');
  });

  test('自动识别同族语言时自动反向互译', () => {
    expect(pickTargetLanguage('zh', 'zh-Hans', false)).toBe('en');
    expect(pickTargetLanguage('en', 'en', false)).toBe('zh-Hans');
    expect(pickTargetLanguage('ja', 'zh-Hans', false)).toBe('zh-Hans');
  });

  test('reverseTarget 与 getLanguageDisplayName 行为稳定', () => {
    expect(reverseTarget('en')).toBe('zh-Hans');
    expect(reverseTarget('zh-Hans')).toBe('en');
    expect(getLanguageDisplayName('zh-Hant')).toBe('繁体中文');
    expect(getLanguageDisplayName('zh-Hans')).toBe('中文');
  });
});
