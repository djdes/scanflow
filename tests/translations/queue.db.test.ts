import express from 'express';
import request from 'supertest';
import translations from '../../src/api/routes/translations';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeTestDb, resetDb } from '../helpers/db';
import { AiUnavailableError } from '../../src/ai/errors';
import { tickNightlyTranslation } from '../../src/translations/nightlyRunner';
import { readAutoJob, resumePendingTranslation, startBatchLanguageJob, stopLanguageJob } from '../../src/translations/autoJobRunner';
import { listLanguageStats, noteTranslationWrite, upsertManualOverride, writeAutomaticRows } from '../../src/translations/store';
import { readHiddenLocalesSnapshot, readTranslationOverridesSnapshot } from '../../src/translations/snapshots';
import { setLocaleVisibility } from '../../src/translations/editorService';
import { isAiConfiguredForTranslations, translateBatchWithAi } from '../../src/translations/autoTranslate';
import { TARGET_LOCALES } from '../../src/i18n/locales';

vi.mock('../../src/translations/autoTranslate', () => ({
  AUTO_TRANSLATE_BATCH: 30,
  isAiConfiguredForTranslations: vi.fn(),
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
    vi.mocked(isAiConfiguredForTranslations).mockReset().mockResolvedValue({ ok: true, engine: 'gpt' });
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

  it('ждёт лимит без вызовов ИИ и возобновляет весь пакет один раз даже при выключенном ночном переводе', async () => {
    const retryAtMs = Date.now() + 6 * 86400_000;
    vi.mocked(isAiConfiguredForTranslations).mockResolvedValueOnce({
      ok: false, engine: 'gpt', detail: 'quota', retryAtMs,
    });
    const batch = { ...started, locales: ['en', 'uz', 'kk', 'be', 'de', 'pl'] as const };
    const result = await startBatchLanguageJob({ ...batch, locales: [...batch.locales] });
    expect(result).toMatchObject({ ok: true, job: { status: 'waiting', retryAtMs, engine: 'gpt', autoPublish: true } });
    expect(await startBatchLanguageJob({ ...started, locales: ['de'] })).toMatchObject({ ok: false, code: 'job_running' });
    await tickNightlyTranslation(new Date(retryAtMs - 1));
    expect(translate).not.toHaveBeenCalled();
    await upsertManualOverride({ locale: 'en', key: 'a', value: 'One', sourceRu: 'Один', userId: 1 });
    translate.mockImplementation(async (locale, items) => ({
      accepted: Object.fromEntries(items.map(i => [i.key, locale + i.key])), rejected: [],
    }));
    const due = new Date(retryAtMs);
    await Promise.all([tickNightlyTranslation(due), tickNightlyTranslation(due)]);
    await vi.waitFor(async () => expect((await readAutoJob())?.status).toBe('done'), { timeout: 10000 });
    expect(translate.mock.calls.map(args => args[0])).toEqual(batch.locales);
    expect(translate.mock.calls.every(args => args[2] === 'gpt')).toBe(true);
    expect(translate.mock.calls[0][1].map(item => item.key)).not.toContain('a');
    expect(readTranslationOverridesSnapshot('en').a).toBe('One');
    expect(readHiddenLocalesSnapshot()).toEqual(TARGET_LOCALES.filter(l => !batch.locales.some(code => code === l)));
  });

  it('при 429 в работе сохраняет очередь, а отмена снимает ожидание навсегда', async () => {
    const retryAtMs = Date.now() + 120000;
    translate.mockRejectedValueOnce(new AiUnavailableError('rate_limited', retryAtMs));
    await startBatchLanguageJob({ ...started, locales: ['kk', 'pl'] });
    await vi.waitFor(async () => expect(await readAutoJob()).toMatchObject({
      status: 'waiting', locale: 'kk', retryAtMs, queue: ['pl'], autoPublish: true, consecutiveFailures: 0,
    }), { timeout: 5000 });
    expect(await stopLanguageJob()).toMatchObject({ status: 'stopped', retryAtMs: null });
    expect(await resumePendingTranslation(new Date(retryAtMs + 1000))).toBe(false);
    expect(translate).toHaveBeenCalledTimes(1);
  });

  it('открывает готовый на 80% язык, даже если на оставшейся строке пришёл лимит', async () => {
    await writeAutomaticRows('pl', [
      { key: 'a', value: 'Jeden', sourceRu: 'Один' },
      { key: 'b', value: 'Dwa', sourceRu: 'Два' },
      { key: 'c', value: 'Trzy', sourceRu: 'Три' },
      { key: 'd', value: 'Cztery', sourceRu: 'Четыре' },
    ]);
    await setLocaleVisibility('pl', false, actor);
    translate.mockRejectedValueOnce(new AiUnavailableError('rate_limited', Date.now() + 120000));
    await startBatchLanguageJob({ ...started, locales: ['pl', 'de'] });
    await vi.waitFor(async () => {
      expect(await readAutoJob()).toMatchObject({ status: 'waiting', locale: 'pl', queue: ['de'] });
      expect(readHiddenLocalesSnapshot()).not.toContain('pl');
    }, { timeout: 5000 });
    expect(readHiddenLocalesSnapshot()).toContain('de');
    expect(readTranslationOverridesSnapshot('pl').c).toBe('Trzy');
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
