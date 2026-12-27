import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, initDb } from '../../src/database/db';
import { cleanDb } from '../helpers/db';
import { listLanguageStats, readPlatformSetting, updatePlatformSetting, writeAutomaticRows, upsertManualOverride } from '../../src/translations/store';

describe.runIf((process.env.DB_NAME || '').includes('test'))('translations store DB integration', () => {
  beforeEach(async () => {
    await initDb();
    await cleanDb();
  });

  afterAll(async () => {
    await closeDb();
  });

  it('never overwrites manual edits with automatic rows', async () => {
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
  });

  it('updates platform_settings atomically via CAS', async () => {
    const out = await updatePlatformSetting('i18n.test_key', (cur) => ({ next: cur ? `${cur},b` : 'a', result: true }));
    expect(out).toBe(true);
    expect(await readPlatformSetting('i18n.test_key')).toBe('a');
  });
});
