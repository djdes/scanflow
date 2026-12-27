import { describe, it, expect, beforeAll, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

vi.mock('../../src/database/db', () => ({ getDb: () => ({ prepare: () => ({ get: async () => undefined, all: async () => [], run: async () => ({ changes: 0, lastInsertRowid: 0 }) }) }) }));
vi.mock('../../src/watcher/fileWatcher', () => ({ FileWatcher: class {} }));
vi.mock('../../src/mapping/nomenclatureMapper', () => ({ NomenclatureMapper: class {} }));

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
});
