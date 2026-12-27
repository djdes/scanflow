import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { isStaleOverride, nothingToTranslate, selectSafeOverrides, validateOverride } from '../../src/translations/catalog';
import { buildCategories } from '../../src/translations/categories';
import { highlightSegments, normalizeSearchText, pageWindow, searchRank } from '../../src/translations/search';
import { isAutoCandidate, matchesFilter, parseTranslationView, translationViewSearch } from '../../src/translations/view';
import { buildAutoTranslatePrompt, parseAutoTranslateReply, pluralCategories } from '../../src/translations/autoTranslate';
import { backoffDelayMs, createRunningJob, isJobLive, isJobStale, parseAutoJobState } from '../../src/translations/autoJob';
import { isLocaleDue, isNightInMoscow, markTried, NIGHTLY_RETRY_MS } from '../../src/translations/nightly';
import { TARGET_LOCALES } from '../../src/i18n/locales';
import { parseHiddenLocalesSetting, getMergedCatalog, writeHiddenLocalesSnapshot, readHiddenLocalesSnapshot, writeTranslationOverridesSnapshot } from '../../src/translations/snapshots';

describe('translations core helpers', () => {
  it('keeps unpublished targets hidden until an explicit visibility decision', () => {
    expect(parseHiddenLocalesSetting(null)).toEqual(TARGET_LOCALES);
    expect(parseHiddenLocalesSetting('bad json')).toEqual(TARGET_LOCALES);
    expect(parseHiddenLocalesSetting('[]')).toEqual([]);
    expect(parseHiddenLocalesSetting('["en", "en", "ru", "xx"]')).toEqual(['en']);
  });

  it('validates overrides and detects stale/untranslatable rows', () => {
    expect(nothingToTranslate('PDF 123')).toBe(true);
    expect(nothingToTranslate('Привет')).toBe(false);
    expect(validateOverride({ locale: 'ru', value: '   ', base: 'Привет', sourceRu: 'Привет' })).toEqual({ ok: true, kind: 'reset' });
    expect(validateOverride({ locale: 'ru', value: 'Привет', base: 'Привет', sourceRu: 'Привет' })).toEqual({ ok: true, kind: 'reset' });
    expect(validateOverride({ locale: 'en', value: 'Hello', base: 'Привет', sourceRu: 'Привет' })).toEqual({ ok: true, kind: 'save', value: 'Hello' });
    expect(validateOverride({ locale: 'en', value: 'Привет', base: 'Привет', sourceRu: 'Привет', keep: true })).toEqual({ ok: true, kind: 'save', value: 'Привет' });
    expect(validateOverride({ locale: 'en', value: 'Bad \uFFFD', base: 'Привет', sourceRu: 'Привет' }).ok).toBe(false);
    expect(validateOverride({ locale: 'en', value: 'No arg', base: 'Привет {name}', sourceRu: 'Привет {name}' }).ok).toBe(false);
    expect(isStaleOverride({ locale: 'en', sourceRu: 'Старый' }, 'Новый')).toBe(true);
    expect(isStaleOverride({ locale: 'ru', sourceRu: 'Старый' }, 'Новый')).toBe(false);

    const safe = selectSafeOverrides('en', { k1: 'Привет {name}', k2: 'Да' }, { k1: 'Broken', k2: 'Yes' }, { k1: 'Привет {name}', k2: 'Да' });
    expect(safe).toEqual({ k2: 'Yes' });
  });

  it('ranks search, highlights matches, builds categories and 7-slot pagination', () => {
    expect(normalizeSearchText('Ёлка İstanbul')).toBe('елка istanbul');
    expect(searchRank('nav.invoices', ['Накладные'], 'nav.invoices')).toBe(0);
    expect(searchRank('nav.invoices', ['Накладные'], 'наклад')).toBe(4);
    expect(searchRank('nav.invoices', ['Накладные'], 'xyz')).toBeNull();
    expect(highlightSegments('Привет мир', 'мир').some((s) => s.match && s.text === 'мир')).toBe(true);
    expect(pageWindow(5, 20)).toEqual([1, 'ellipsis', 4, 5, 6, 'ellipsis', 20]);
    expect(pageWindow(1, 20)).toHaveLength(7);

    const cats = buildCategories(['landing.abc', 'nav.save', 'custom.item']);
    expect(cats.map((c) => c.id)).toEqual(['landing', 'cabinet-nav', 'ns:custom']);
  });

  it('handles filters, candidates, view params, auto-translate reply checks', () => {
    const manualCell = { value: 'Hi', manual: true, automatic: false, untranslated: false, stale: true, updatedAt: null };
    const autoStale = { value: 'Hi', manual: false, automatic: true, untranslated: false, stale: true, updatedAt: null };
    const missing = { value: null, manual: false, automatic: false, untranslated: true, stale: false, updatedAt: null };
    expect(matchesFilter(manualCell, 'modified')).toBe(true);
    expect(matchesFilter(autoStale, 'modified')).toBe(false);
    expect(isAutoCandidate(manualCell)).toBe(false);
    expect(isAutoCandidate(autoStale)).toBe(true);
    expect(isAutoCandidate(missing)).toBe(true);

    const parsed = parseTranslationView({ section: 'blog', filter: 'stale', q: 'ocr', page: '3', locales: 'en,de,fr,es,nl' });
    expect(parsed.locales).toEqual(['en', 'de', 'fr', 'es']);
    expect(translationViewSearch(parsed)).toContain('section=blog');

    expect(pluralCategories('en')).toContain('other');
    const prompt = buildAutoTranslatePrompt('en', [{ key: 'k1', ru: 'Привет {name}' }]);
    expect(prompt.system).toContain('ScanFlow');
    const reply = parseAutoTranslateReply(
      JSON.stringify({ k1: 'Hello {name}', k2: 'Missing arg' }),
      [{ key: 'k1', ru: 'Привет {name}' }, { key: 'k2', ru: 'Всего {count}' }],
    );
    expect(reply.accepted).toEqual({ k1: 'Hello {name}' });
    expect(reply.rejected).toEqual(['k2']);
  });

  it('evaluates auto-job staleness, backoff and nightly MSK schedule', () => {
    const job = createRunningJob({ id: 'j1', locale: 'en', total: 10, startedBy: 1, startedByName: 'admin', now: new Date('2026-12-27T00:00:00Z') });
    expect(isJobLive(job, Date.parse('2026-12-27T00:01:00Z'))).toBe(true);
    expect(isJobStale(job, Date.parse('2026-12-27T00:02:00Z'))).toBe(true);
    const waiting = { ...job, engine: 'gpt', status: 'waiting', retryAtMs: Date.now() + 600000 };
    expect(isJobLive(parseAutoJobState(JSON.stringify(waiting)))).toBe(true);
    expect(parseAutoJobState(JSON.stringify({ ...waiting, retryAtMs: 0 }))).toBeNull();
    expect(parseAutoJobState(JSON.stringify({ ...waiting, engine: undefined }))).toBeNull();
    expect(parseAutoJobState(JSON.stringify({ ...job, engine: undefined }))).toMatchObject({ engine: null, status: 'running' });
    expect(backoffDelayMs(1)).toBe(15_000);
    expect(backoffDelayMs(10)).toBe(120_000);

    expect(isNightInMoscow(new Date('2026-12-27T21:00:00Z'))).toBe(true); // 00:00 MSK
    expect(isNightInMoscow(new Date('2026-12-27T10:00:00Z'))).toBe(false); // 13:00 MSK
    const ns = markTried({ enabled: true, tried: {} }, 'en', new Date('2026-12-27T00:00:00Z'));
    expect(isLocaleDue(ns, 'en', Date.parse('2026-12-27T01:00:00Z'))).toBe(false);
    expect(isLocaleDue(ns, 'en', Date.parse('2026-12-27T00:00:00Z') + NIGHTLY_RETRY_MS + 1000)).toBe(true);
  });

  it('merges disk snapshots with fallback chain ru -> en -> locale', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-tr-snap-'));
    try {
      const base = { a: 'Один', b: 'Два', c: 'Три' };
      writeTranslationOverridesSnapshot('ru', { a: 'Раз' }, tmp);
      writeTranslationOverridesSnapshot('en', { a: 'One', b: 'Two' }, tmp);
      writeTranslationOverridesSnapshot('de', { b: 'Zwei' }, tmp);
      writeHiddenLocalesSnapshot(['tg', 'ru'], tmp);

      expect(readHiddenLocalesSnapshot(tmp)).toEqual(['tg']);
      const mergedDe = getMergedCatalog('de', { cacheDir: tmp, baseCatalog: base });
      expect(mergedDe).toEqual({ a: 'One', b: 'Zwei', c: 'Три' });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
