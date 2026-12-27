import path from 'path';
import { describe, expect, it } from 'vitest';
import { messageArguments } from '../../src/i18n/icu';
import { extractJsStrings, extractSiteJsCatalogs } from '../../src/i18n/jsExtractor';
import { RU_MESSAGES } from '../../src/i18n/ruMessages';

describe('RU_MESSAGES integrity and JS extractor', () => {
  it('every RU_MESSAGES entry is non-empty and parses as valid ICU', () => {
    const entries = Object.entries(RU_MESSAGES);
    expect(entries.length).toBeGreaterThan(400);
    for (const [key, val] of entries) {
      expect(val.trim(), `empty value for ${key}`).not.toBe('');
      expect(() => messageArguments(val), `invalid ICU in ${key}: ${val}`).not.toThrow();
    }
  });

  it('keeps ICU markup valid when Russian labels are translated into Latin script', () => {
    for (const [key, ru] of Object.entries(RU_MESSAGES)) {
      // Например, /<код> после перевода в /<code> превращается в незакрытый тег.
      const latin = ru.replace(/[А-Яа-яЁё]+/g, 'word');
      expect(() => messageArguments(latin), `invalid markup after translation of ${key}`).not.toThrow();
    }
  });

  it('extractJsStrings ignores comments and template expressions and captures clean UI literals', () => {
    const src = `
      // Комментарий не должен попасть
      /* Блочный комментарий тоже */
      const a = 'Загрузить накладную';
      const b = "Проверить поставщика";
      const c = \`Статическая строка без подстановок\`;
      const d = \`Динамическая \${name}\`;
      const e = '<div>HTML кусок</div>';
      const f = 'English only';
    `;
    const list = extractJsStrings(src);
    expect(list).toContain('Загрузить накладную');
    expect(list).toContain('Проверить поставщика');
    expect(list).toContain('Статическая строка без подстановок');
    expect(list).not.toContain('Комментарий не должен попасть');
    expect(list).not.toContain('Блочный комментарий тоже');
    expect(list).not.toContain('English only');
    expect(list.some((s) => s.includes('HTML кусок'))).toBe(false);
    expect(list.some((s) => s.includes('Динамическая'))).toBe(false);
  });

  it('extractSiteJsCatalogs extracts real cabinet and mobile JS UI keys', () => {
    const catalog = extractSiteJsCatalogs(path.resolve(process.cwd(), 'public'));
    const keys = Object.keys(catalog);
    expect(keys.some((k) => k.startsWith('jsCabinet.'))).toBe(true);
    expect(keys.some((k) => k.startsWith('jsMobile.'))).toBe(true);
  });
});
