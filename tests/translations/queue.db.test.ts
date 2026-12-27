import express from 'express';
import request from 'supertest';
import translations from '../../src/api/routes/translations';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeTestDb, resetDb } from '../helpers/db';
import { readAutoJob, startBatchLanguageJob, stopLanguageJob } from '../../src/translations/autoJobRunner';
import { listLanguageStats, noteTranslationWrite, upsertManualOverride, writeAutomaticRows } from '../../src/translations/store';
import { readHiddenLocalesSnapshot, readTranslationOverridesSnapshot } from '../../src/translations/snapshots';
import { setLocaleVisibility } from '../../src/translations/editorService';
import { translateBatchWithAi } from '../../src/translations/autoTranslate';
import { TARGET_LOCALES } from '../../src/i18n/locales';

vi.mock('../../src/translations/autoTranslate', () => ({
  AUTO_TRANSLATE_BATCH: 30,
  isAiConfiguredForTranslations: async () => ({ ok: true }),
  translateBatchWithAi: vi.fn(),
}));
vi.mock('../../src/notifications/telegram/telegramClient', () => ({ sendMessage: vi.fn() }));
vi.mock('../../src/translations/snapshots', async (original) => ({
  ...await original<typeof import('../../src/translations/snapshots')>(),
  getBaseCatalog: () => ({ a: 'Один', b: 'Два', c: 'Три', d: 'Четыре', e: 'Пять', nonText: 'PDF' }),
}));

const actor = { userId: 1, username: 'admin', canManageLanguages: true, canEditTranslations: true };
const started = { startedBy: 1, startedByName: 'admin', autoPublish: true };
const translate = vi.mocked(translateBatchWithAi);

describe.runIf((process.env.DB_NAME || '').includes('test'))('очередь переводов с реальным хранилищем', () => {
  let cache: string;
  beforeAll(() => {
    cache = mkdtempSync(join(tmpdir(), 'sf-i18n-test-'));
    vi.stubEnv('PROMO_CACHE_DIR', cache);
  });
  beforeEach(async () => {
    await resetDb();
    noteTranslationWrite();
    translate.mockReset();
  });
  afterAll(async () => {
    await closeTestDb();
    vi.unstubAllEnvs();
    rmSync(cache, { recursive: true, force: true });
  });

  it('сохраняет пачку из админки и обновляет все затронутые языки даже при ошибке в одной строке', async () => {
    const app = express();
    app.use(express.json(), (req, _res, next) => {
      Object.assign(req, { user: { id: 1, role: 'admin', username: 'admin' } });
      next();
    });
    app.use('/api/translations', translations);
    const saved = await request(app).put('/api/translations').send({ items: [
      { locale: 'pl', key: 'a', value: 'Jeden' },
      { locale: 'pl', key: 'b', value: 'Dwa' },
      { locale: 'de', key: 'a', value: 'Eins' },
      { locale: 'de', key: 'b', value: '{unexpected}' },
    ] });
    expect(saved.status).toBe(200);
    expect(saved.body.savedCount).toBe(3);
    expect(saved.body.results[3]).toMatchObject({ ok: false, code: 'argument_mismatch' });
    expect(readTranslationOverridesSnapshot('pl')).toEqual({ a: 'Jeden', b: 'Dwa' });
    expect(readTranslationOverridesSnapshot('de')).toEqual({ a: 'Eins' });
  });

  it('держит очередь до последнего языка, включает с 80% и сохраняет ручные правки', async () => {
    await upsertManualOverride({ locale: 'en', key: 'a', value: 'One', sourceRu: 'Один', userId: 1 });
    await writeAutomaticRows('de', [{ key: 'a', value: 'Alt', sourceRu: 'Старый текст' }]);
    translate.mockImplementation(async (locale, items) => {
      const keys = items.map(i => i.key);
      const rejected = locale === 'en' ? ['e'] : ['d', 'e'];
      return {
        accepted: Object.fromEntries(keys.filter(k => !rejected.includes(k)).map(k => [k, locale + '-' + k])),
        rejected,
      };
    });
    const result = await startBatchLanguageJob({ ...started, locales: ['en', 'en', 'de'] });
    if (!result.ok) throw new Error(result.code);
    expect(result.job.queue).toEqual(['de']);
    await vi.waitFor(async () => expect((await readAutoJob())?.status).toBe('done'), { timeout: 5000 });
    expect(await readAutoJob()).toMatchObject({ id: result.job.id, locale: 'de', done: 3, rejected: 2, queue: [] });
    expect(translate.mock.calls.map(args => args[0])).toEqual(['en', 'de']);
    expect(readTranslationOverridesSnapshot('en').a).toBe('One');
    expect(readHiddenLocalesSnapshot()).toEqual(TARGET_LOCALES.filter(l => l !== 'en'));
    const stats = await listLanguageStats(undefined, ['en', 'de']);
    expect(stats[1]).toMatchObject({ total: 5, manual: 1, percent: 80 });
    expect(stats[2]).toMatchObject({ total: 5, percent: 60 });
  });

  it('останавливается даже на последней пачке, не открывает язык и не теряет очередь', async () => {
    translate.mockImplementation(async () => {
      await stopLanguageJob();
      return { accepted: { a: 'One', b: 'Two', c: 'Three', d: 'Four', e: 'Five' }, rejected: [] };
    });
    const hidden = await setLocaleVisibility('de', true, actor);
    expect(hidden).toEqual(TARGET_LOCALES.filter(l => l !== 'de'));
    await startBatchLanguageJob({ ...started, locales: ['en', 'pl'] });
    await vi.waitFor(async () => expect((await readAutoJob())?.status).toBe('stopped'), { timeout: 5000 });
    expect(await readAutoJob()).toMatchObject({ locale: 'en', queue: ['pl'], autoPublish: true });
    expect(readHiddenLocalesSnapshot()).toEqual(hidden);
    expect(translate).toHaveBeenCalledTimes(1);
  });

  it('не учитывает устаревшие ручные переводы в пороге публикации', async () => {
    await upsertManualOverride({ locale: 'en', key: 'a', value: 'Old', sourceRu: 'Старая строка', userId: 1 });
    await writeAutomaticRows('en', [
      { key: 'b', value: 'Two', sourceRu: 'Два' },
      { key: 'c', value: 'Three', sourceRu: 'Три' },
      { key: 'd', value: 'Four', sourceRu: 'Четыре' },
    ]);
    const [, stats] = await listLanguageStats(undefined, ['en']);
    expect(stats).toMatchObject({ stale: 1, translated: 4, missing: 1, percent: 60 });
  });
});
