import { describe, it, expect } from 'vitest';
import {
  DEFAULT_GLOSSARY_ENTRIES,
  formatGlossaryForPrompt,
  glossaryAllowedCyrillicTerms,
  type GlossaryEntry,
} from '../../src/translations/glossary';
import { buildAutoTranslatePrompt, hasUnexpectedCyrillic } from '../../src/translations/autoTranslate';
import { evaluateLocaleQuality } from '../../src/translations/qualityAudit';
import { createRunningJob, parseAutoJobState } from '../../src/translations/autoJob';
import type { StoredOverrideRow } from '../../src/translations/store';

function makeGlossary(): GlossaryEntry[] {
  return DEFAULT_GLOSSARY_ENTRIES.map((e, i) => ({
    ...e,
    id: i + 1,
    updatedById: null,
    updatedByName: null,
    updatedAt: null,
  }));
}

describe('managed glossary & auto-translate integration', () => {
  it('formats locale-specific glossary rules and passes them into prompt', () => {
    const entries = makeGlossary();
    const block = formatGlossaryForPrompt('uz', entries);
    expect(block).toContain('Накладная -> Yuk xati');
    expect(block).toContain('НДС -> QQS');
    const prompt = buildAutoTranslatePrompt('uz', [{ key: 'k', ru: 'Накладная' }], entries);
    expect(prompt.system).toContain('Накладная -> Yuk xati');
  });

  it('respects custom doNotTranslate Cyrillic terms in hasUnexpectedCyrillic', () => {
    const custom: GlossaryEntry[] = [
      {
        id: 99,
        term: 'МаркировкаРФ',
        doNotTranslate: true,
        translations: {},
        note: null,
        updatedById: 1,
        updatedByName: 'admin',
        updatedAt: null,
      },
    ];
    const allowed = glossaryAllowedCyrillicTerms(custom);
    expect(hasUnexpectedCyrillic('en', 'Check МаркировкаРФ status', allowed)).toBe(false);
    expect(hasUnexpectedCyrillic('en', 'Check Накладная status', allowed)).toBe(true);
  });
});

describe('quality audit', () => {
  it('detects all 6 issue kinds cleanly', () => {
    const base: Record<string, string> = {
      'a.icu': 'Всего {count} фото',
      'b.cyr': 'Открыть накладную',
      'c.copy': 'Загрузить файл',
      'd.stale': 'Новый текст',
      'e.nums': 'Проверка за 30 секунд',
      'f.long': 'Сохранить',
      'g.ok': 'Поставщик',
    };
    const mkRow = (key: string, value: string, sourceRu: string | null = base[key]): StoredOverrideRow => ({
      locale: 'en',
      key,
      value,
      sourceRu,
      updatedById: 1,
      updatedAt: '2026-12-27T00:00:00Z',
    });
    const targetRows = new Map<string, StoredOverrideRow>([
      ['a.icu', mkRow('a.icu', 'Total {wrong} photos')],
      ['b.cyr', mkRow('b.cyr', 'Open накладную now')],
      ['c.copy', mkRow('c.copy', 'Загрузить файл')],
      ['d.stale', mkRow('d.stale', 'New text', 'Старый текст')],
      ['e.nums', mkRow('e.nums', 'Check in a moment')],
      ['f.long', mkRow('f.long', 'Click here immediately to persist all modifications')],
      ['g.ok', mkRow('g.ok', 'Supplier')],
    ]);

    const report = evaluateLocaleQuality({
      locale: 'en',
      base,
      targetRows,
      glossary: makeGlossary(),
    });

    expect(report.translatedKeys).toBe(7);
    expect(report.countsByKind.icu_invalid).toBe(1);
    expect(report.countsByKind.cyrillic_leftover).toBeGreaterThanOrEqual(1);
    expect(report.countsByKind.untranslated_copy).toBe(1);
    expect(report.countsByKind.stale).toBe(1);
    expect(report.countsByKind.number_mismatch).toBe(1);
    expect(report.countsByKind.too_long).toBe(1);
    expect(report.issues.find((i) => i.key === 'g.ok')).toBeUndefined();
  });
});

describe('autoJob queue & autoPublish state', () => {
  it('round-trips queue and autoPublish fields through JSON serialization', () => {
    const job = createRunningJob({
      id: 'abc123',
      locale: 'en',
      total: 100,
      startedBy: 1,
      startedByName: 'admin',
      queue: ['uz', 'kk', 'ky'],
      autoPublish: true,
    });
    const parsed = parseAutoJobState(JSON.stringify(job));
    expect(parsed).not.toBeNull();
    expect(parsed?.queue).toEqual(['uz', 'kk', 'ky']);
    expect(parsed?.autoPublish).toBe(true);
  });
});
