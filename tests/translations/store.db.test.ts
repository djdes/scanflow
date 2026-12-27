import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, initDb } from '../../src/database/db';
import { cleanDb } from '../helpers/db';
import { deleteAutomaticOverrides, listLanguageStats, readPlatformSetting, updatePlatformSetting, writeAutomaticRows, upsertManualOverride } from '../../src/translations/store';

describe.runIf((process.env.DB_NAME || '').includes('test'))('translations store DB integration', () => {
  beforeEach(async () => {
    await initDb();
    await cleanDb();
  });

  afterAll(async () => {
    await closeDb();
  });

  it('never overwrites manual edits with automatic rows and deletes only automatic rows on reset', async () => {
    await upsertManualOverride({ locale: 'en', key: 'nav.invoices', value: 'Human Invoices', sourceRu: 'Накладные', userId: 1 });
    await writeAutomaticRows('en', [
      { key: 'nav.invoices', value: 'Auto Invoices', sourceRu: 'Накладные' },
      { key: 'nav.settings', value: 'Auto Settings', sourceRu: 'Настройки' },
    ]);
    const stats = await listLanguageStats({ 'nav.invoices': 'Накладные', 'nav.settings': 'Настройки' });
    const en = stats.find((s) => s.locale === 'en');
    expect(en?.manual).toBe(1);
    expect(en?.automatic).toBe(1);
    expect(en?.percent).toBe(100);

    const deleted = await deleteAutomaticOverrides('en');
    expect(deleted).toBe(1);
    const afterReset = await listLanguageStats({ 'nav.invoices': 'Накладные', 'nav.settings': 'Настройки' });
    const enAfter = afterReset.find((s) => s.locale === 'en');
    expect(enAfter?.manual).toBe(1);
    expect(enAfter?.automatic).toBe(0);
  });

  it('updates platform_settings atomically via CAS', async () => {
    const out = await updatePlatformSetting('i18n.test_key', (cur) => ({ next: cur ? `${cur},b` : 'a', result: true }));
    expect(out).toBe(true);
    expect(await readPlatformSetting('i18n.test_key')).toBe('a');
  });
});
