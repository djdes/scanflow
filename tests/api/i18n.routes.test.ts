import { describe, it, expect, beforeAll, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

vi.mock('../../src/database/db', () => ({ getDb: () => ({ prepare: () => ({ get: async () => undefined, all: async () => [], run: async () => ({ changes: 0, lastInsertRowid: 0 }) }) }) }));
vi.mock('../../src/watcher/fileWatcher', () => ({ FileWatcher: class {} }));
vi.mock('../../src/mapping/nomenclatureMapper', () => ({ NomenclatureMapper: class {} }));
vi.mock('../../src/database/repositories/userRepo', () => ({
  userRepo: {
    findByApiKey: async (key: string) => {
      if (key === 'admin-key') {
        return { id: 1, username: 'admin', role: 'admin', is_superadmin: 1, is_blocked: 0, can_edit_translations: 1 };
      }
      if (key === 'translator-key') {
        return { id: 2, username: 'translator', role: 'user', is_superadmin: 0, is_blocked: 0, can_edit_translations: 1 };
      }
      if (key === 'plain-user-key') {
        return { id: 3, username: 'plain', role: 'user', is_superadmin: 0, is_blocked: 0, can_edit_translations: 0 };
      }
      return undefined;
    },
  },
}));

import { createServer } from '../../src/api/server';
import { FileWatcher } from '../../src/watcher/fileWatcher';
import { NomenclatureMapper } from '../../src/mapping/nomenclatureMapper';

let app: express.Express;

beforeAll(() => {
  app = createServer(new FileWatcher() as never, new NomenclatureMapper() as never);
});

describe('i18n public and localized routes', () => {
  it('GET /api/i18n/bundle returns dictionary without auth', async () => {
    const res = await request(app).get('/api/i18n/bundle?locale=en&scope=cabinet&textMap=1');
    expect(res.status).toBe(200);
    expect(res.body.locale).toBe('en');
    expect(res.body.offered).toContain('ru');
    expect(res.body.messages['language.label']).toBe('Язык');
  });

  it('GET /api/i18n/currency returns currency payload', async () => {
    const res = await request(app).get('/api/i18n/currency?locale=de');
    expect(res.status).toBe(200);
    expect(res.body.currency).toBe('EUR');
    expect(res.body).toHaveProperty('perRub');
  });

  it('serves indexed localized landing /en without noindex and non-indexed /es with noindex', async () => {
    const en = await request(app).get('/en');
    expect(en.status).toBe(200);
    expect(en.headers['x-robots-tag']).toBeUndefined();
    expect(en.text).toContain('<html lang="en"');
    expect(en.text).toContain('hreflang="x-default"');
    expect(en.text).toContain('data-sf-lang-switch');

    const es = await request(app).get('/es');
    expect(es.status).toBe(200);
    expect(es.headers['x-robots-tag']).toBe('noindex, follow');
    expect(es.text).toContain('<meta name="robots" content="noindex, follow">');
  });

  it('redirects trailing slashes and serves 404 for unknown locale prefixes', async () => {
    const rootSlash = await request(app).get('/en/').redirects(0);
    expect(rootSlash.status).toBe(308);
    expect(rootSlash.headers.location).toBe('/en');

    const blogSlash = await request(app).get('/de/blog/').redirects(0);
    expect(blogSlash.status).toBe(301);
    expect(blogSlash.headers.location).toBe('/de/blog');

    const unknown = await request(app).get('/zz');
    expect(unknown.status).toBe(404);
  });

  it('serves localized blog, legal, and markdown routes', async () => {
    const blog = await request(app).get('/en/blog');
    expect(blog.status).toBe(200);
    expect(blog.text).toContain('<html lang="en"');

    const legal = await request(app).get('/fr/privacy');
    expect(legal.status).toBe(200);
    expect(legal.headers['x-robots-tag']).toBe('noindex, follow');

    const md = await request(app).get('/en/index.md');
    expect(md.status).toBe(200);
    expect(md.headers['content-type']).toMatch(/text\/markdown/);
  });

  it('includes xhtml:link alternates in sitemap.xml for indexed locales only', async () => {
    const res = await request(app).get('/sitemap.xml');
    expect(res.status).toBe(200);
    expect(res.text).toContain('xmlns:xhtml="http://www.w3.org/1999/xhtml"');
    expect(res.text).toContain('<loc>https://scanflow.ru/en</loc>');
    expect(res.text).toContain('hreflang="x-default"');
    expect(res.text).not.toContain('<loc>https://scanflow.ru/es</loc>');
  });

  it('protects /api/translations with apiKeyAuth', async () => {
    const res = await request(app).get('/api/translations');
    expect(res.status).toBe(401);
  });

  it('serves localized 404 page for /en/<missing> and localizes JSON-LD on /en/blog', async () => {
    const nf = await request(app).get('/en/definitely-missing-page');
    expect(nf.status).toBe(404);
    expect(nf.headers['content-type']).toMatch(/html/);
    expect(nf.text).toContain('<html lang="en"');

    const blogEn = await request(app).get('/en/blog');
    expect(blogEn.status).toBe(200);
    expect(blogEn.text).toContain('"url":"https://scanflow.ru/en/blog"');
  });

  it('enforces RBAC on /api/translations and new admin endpoints', async () => {
    const plain = await request(app)
      .get('/api/translations')
      .set('x-api-key', 'plain-user-key');
    expect(plain.status).toBe(403);

    const translatorList = await request(app)
      .get('/api/translations?locales=en')
      .set('x-api-key', 'translator-key');
    expect(translatorList.status).toBe(200);
    expect(translatorList.body.view.locales).toEqual(['en']);
    expect(translatorList.body.actor.canEditTranslations).toBe(true);
    expect(translatorList.body.actor.canManageLanguages).toBe(false);

    const translatorExport = await request(app)
      .get('/api/translations/export?locale=en')
      .set('x-api-key', 'translator-key');
    expect(translatorExport.status).toBe(200);
    expect(translatorExport.body.locale).toBe('en');

    const translatorPatchVis = await request(app)
      .patch('/api/translations')
      .set('x-api-key', 'translator-key')
      .send({ hideIncompleteBelow: 80 });
    expect(translatorPatchVis.status).toBe(403);

    const translatorResetAuto = await request(app)
      .delete('/api/translations/auto-rows?locale=en')
      .set('x-api-key', 'translator-key');
    expect(translatorResetAuto.status).toBe(403);

    const adminResetAuto = await request(app)
      .delete('/api/translations/auto-rows?locale=en')
      .set('x-api-key', 'admin-key');
    expect(adminResetAuto.status).toBe(200);
    expect(adminResetAuto.body.locale).toBe('en');

    const adminBadImport = await request(app)
      .post('/api/translations/import')
      .set('x-api-key', 'admin-key')
      .send({ locale: 'zz', entries: { 'language.label': 'X' } });
    expect(adminBadImport.status).toBe(400);
    expect(adminBadImport.body.error).toBe('unknown_locale');
  });
});
