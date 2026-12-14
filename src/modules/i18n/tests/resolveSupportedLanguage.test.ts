import { describe, expect, it } from 'vitest';

import { resolveSupportedLanguage } from '@/modules/i18n/languages';

describe('resolveSupportedLanguage', () => {
  it('matches exact supported language tags case-insensitively', () => {
    expect(resolveSupportedLanguage('zh-CN')).toBe('zh-CN');
    expect(resolveSupportedLanguage('zh-cn')).toBe('zh-CN');
    expect(resolveSupportedLanguage('pt_BR')).toBe('pt-BR');
  });

  it('maps regional browser locales to the closest supported language', () => {
    expect(resolveSupportedLanguage('zh-Hans-CN')).toBe('zh-CN');
    expect(resolveSupportedLanguage('zh-SG')).toBe('zh-CN');
    expect(resolveSupportedLanguage('zh-HK')).toBe('zh-TW');
    expect(resolveSupportedLanguage('zh-Hant')).toBe('zh-TW');
    expect(resolveSupportedLanguage('en-US')).toBe('en');
    expect(resolveSupportedLanguage('ja-JP')).toBe('ja');
    expect(resolveSupportedLanguage('pt-PT')).toBe('pt-BR');
  });

  it('returns null for unsupported or blank values', () => {
    expect(resolveSupportedLanguage('')).toBeNull();
    expect(resolveSupportedLanguage(null)).toBeNull();
    expect(resolveSupportedLanguage('sv-SE')).toBeNull();
  });
});
