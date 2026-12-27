import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

vi.mock('../../src/database/db', () => ({
  getDb: () => ({
    prepare: () => ({
      get: async () => undefined,
      all: async () => [],
      run: async () => ({ changes: 1, lastInsertRowid: 1 }),
    }),
  }),
}));
vi.mock('../../src/watcher/fileWatcher', () => ({ FileWatcher: class {} }));
vi.mock('../../src/mapping/nomenclatureMapper', () => ({ NomenclatureMapper: class {} }));

const setCurrencyPrefMock = vi.fn(async () => undefined);
vi.mock('../../src/database/repositories/userRepo', () => ({
  userRepo: {
    findByApiKey: async (key: string) => {
      if (key === 'admin-en-key') {
        return {
          id: 1,
          username: 'admin',
          role: 'admin',
          is_superadmin: 1,
          is_blocked: 0,
          locale: 'en',
          currency_pref: 'USD',
          can_edit_translations: 1,
        };
      }
      if (key === 'user-uz-key') {
        return {
          id: 2,
          username: 'warehouse',
          role: 'user',
          is_superadmin: 0,
          is_blocked: 0,
          locale: 'uz',
          currency_pref: 'UZS',
          can_edit_translations: 0,
        };
      }
      return undefined;
    },
    setCurrencyPref: (...args: unknown[]) => setCurrencyPrefMock(...args),
  },
}));

import { createServer } from '../../src/api/server';
import { FileWatcher } from '../../src/watcher/fileWatcher';
import { NomenclatureMapper } from '../../src/mapping/nomenclatureMapper';
import { localizeApiErrorText } from '../../src/i18n/apiErrors';
import { clearMergedCatalogCache, writeTranslationOverridesSnapshot } from '../../src/translations/snapshots';

let app: express.Express;
const tmpDirs: string[] = [];

beforeAll(() => {
  app = createServer(new FileWatcher() as never, new NomenclatureMapper() as never);
});

afterEach(() => {
  clearMergedCatalogCache();
  setCurrencyPrefMock.mockClear();
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('API error localization, currency pref & new public localized routes', () => {
  it('leaves Russian API errors untouched and translates non-Russian errors with error_code', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-apierr-'));
    tmpDirs.push(dir);
    writeTranslationOverridesSnapshot('en', {
      'apiError.adminOnly': 'Administrators only',
      'apiError.invalidChatId': 'Invalid chat_id: {detail}',
    }, dir);

    expect(localizeApiErrorText('Доступно только администратору', 'ru', { cacheDir: dir })).toEqual({
      text: 'Доступно только администратору',
      code: null,
    });
    expect(localizeApiErrorText('Доступно только администратору', 'en', { cacheDir: dir })).toEqual({
      text: 'Administrators only',
      code: 'adminOnly',
    });
    expect(localizeApiErrorText('Не похоже на chat_id: abc', 'en', { cacheDir: dir })).toEqual({
      text: 'Invalid chat_id: abc',
      code: 'invalidChatId',
    });
  });

  it('attaches error_code for non-Russian users on 403/400 API responses', async () => {
    const res = await request(app)
      .patch('/api/profile/currency')
      .set('x-api-key', 'user-uz-key')
      .send({ currency: 'BTC' });
    expect(res.status).toBe(400);
    expect(res.body.error_code).toBe('unknownCurrency');
  });

  it('updates display currency via PATCH /api/profile/currency', async () => {
    const ok = await request(app)
      .patch('/api/profile/currency')
      .set('x-api-key', 'user-uz-key')
      .send({ currency: 'KZT' });
    expect(ok.status).toBe(200);
    expect(ok.body.data.currency_pref).toBe('KZT');
    expect(setCurrencyPrefMock).toHaveBeenCalledWith(2, 'KZT');

    const auto = await request(app)
      .patch('/api/profile/currency')
      .set('x-api-key', 'user-uz-key')
      .send({ currency: 'AUTO' });
    expect(auto.status).toBe(200);
    expect(auto.body.data.currency_pref).toBeNull();
  });

  it('serves localized RSS, llms.txt, VTT, leaflet, OG PNG, regional CIS pages, glossary & audit APIs', async () => {
    const rss = await request(app).get('/en/blog/rss.xml');
    expect(rss.status).toBe(200);
    expect(rss.text).toContain('<language>en</language>');

    const llms = await request(app).get('/en/llms.txt');
    expect(llms.status).toBe(200);
    expect(llms.text).toContain('https://scanflow.ru/en/blog');

    const vtt = await request(app).get('/promo/scanflow-overview.en.vtt');
    expect(vtt.status).toBe(200);
    expect(vtt.headers['content-type']).toMatch(/text\/vtt/);
    expect(vtt.text).toContain('WEBVTT');

    const leaflet = await request(app).get('/promo/scanflow-leaflet.en.html');
    expect(leaflet.status).toBe(200);
    expect(leaflet.text).toContain('<html lang="en">');

    const og = await request(app).get('/og/en/landing.png');
    expect(og.status).toBe(200);
    expect(og.headers['content-type']).toMatch(/image\/png/);

    const cisRu = await request(app).get('/solutions/kazakhstan-1c-esf');
    expect(cisRu.status).toBe(200);
    expect(cisRu.text).toContain('<html lang="ru"');

    const cisKk = await request(app).get('/kk/solutions/kazakhstan-1c-esf');
    expect(cisKk.status).toBe(200);
    expect(cisKk.text).toContain('<html lang="kk"');
    expect(cisKk.text).toContain('/og/kk/solutions-kazakhstan-1c-esf.png');

    const glossary = await request(app)
      .get('/api/translations/glossary')
      .set('x-api-key', 'admin-en-key');
    expect(glossary.status).toBe(200);
    expect(Array.isArray(glossary.body.entries)).toBe(true);
    expect(glossary.body.entries.length).toBeGreaterThan(5);

    const audit = await request(app)
      .get('/api/translations/audit?locale=en')
      .set('x-api-key', 'admin-en-key');
    expect(audit.status).toBe(200);
    expect(audit.body.locale).toBe('en');
    expect(audit.body.countsByKind).toBeDefined();
  });
});
