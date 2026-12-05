import { describe, it, expect, beforeAll, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

// Mock all the heavy deps that createServer pulls in, so the test only exercises
// route wiring. We don't need DB/OCR/Sber here.
vi.mock('../../src/database/db', () => ({ getDb: () => ({ prepare: () => ({ get: () => 1 }) }) }));
vi.mock('../../src/watcher/fileWatcher', () => ({ FileWatcher: class {} }));
vi.mock('../../src/mapping/nomenclatureMapper', () => ({ NomenclatureMapper: class {} }));

import { createServer } from '../../src/api/server';
import { FileWatcher } from '../../src/watcher/fileWatcher';
import { NomenclatureMapper } from '../../src/mapping/nomenclatureMapper';

let app: express.Express;

beforeAll(() => {
  app = createServer(new FileWatcher() as never, new NomenclatureMapper() as never);
});

describe('SEO routes', () => {
  it('GET /robots.txt returns 200 text/plain with Sitemap directive', async () => {
    const res = await request(app).get('/robots.txt');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/plain/);
    expect(res.text).toContain('Sitemap: https://scanflow.ru/sitemap.xml');
    expect(res.text).toContain('Disallow: /api/');
    // Яндекс склеивает адреса с метками рекламы и ysclid с чистым адресом
    expect(res.text).toMatch(/^Clean-param: .*\butm_source\b.*\byclid\b.*\bysclid\b.* \/$/m);
  });

  it('GET /sitemap.xml returns 200 application/xml with home and blog entries', async () => {
    const res = await request(app).get('/sitemap.xml');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/xml/);
    expect(res.text).toContain('<loc>https://scanflow.ru/</loc>');
    expect(res.text).toContain('<loc>https://scanflow.ru/blog</loc>');
  });
});

describe('Blog routes', () => {
  it('GET /blog serves the listing page', async () => {
    const res = await request(app).get('/blog');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/html/);
    // The listing page contains the eyebrow text
    expect(res.text).toMatch(/Блог/);
  });

  it('GET /blog/ returns 301 redirect to /blog', async () => {
    const res = await request(app).get('/blog/').redirects(0);
    expect(res.status).toBe(301);
    expect(res.headers['location']).toBe('/blog');
  });

  it('GET /blog/<unknown-slug> returns 404 (not SPA fallback)', async () => {
    const res = await request(app).get('/blog/does-not-exist-xyz');
    expect(res.status).toBe(404);
  });

  it('GET / serves the landing', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/html/);
  });
});

describe('Unknown paths', () => {
  // Раньше любой адрес отдавал главную с кодом 200: поисковики видели дубли
  // главной, а /favicon.ico «существовал» как 100-КБ HTML.
  it('GET /<unknown> returns a 404 HTML page, not the landing', async () => {
    const res = await request(app).get('/privacy-xyz-unknown');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/html/);
    expect(res.text).toContain('Страница не найдена');
    expect(res.text).toContain('noindex');
  });

  it('GET /api/<unknown> returns JSON 404', async () => {
    const res = await request(app).get('/api/definitely-unknown-route');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/json/);
  });
});

describe('Site icons', () => {
  it.each([
    ['/favicon.ico', /icon/],
    ['/icon.svg', /svg/],
    ['/apple-touch-icon.png', /png/],
    ['/site.webmanifest', /manifest|json/],
    ['/og/default.png', /png/],
  ])('GET %s is a real file', async (url, type) => {
    const res = await request(app).get(url);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(type);
  });
});

describe('Landing media', () => {
  // Запись кабинета на главной (#cabinet): видео и постер — настоящие файлы,
  // а не HTML главной или 404 (правило 37).
  it.each([
    ['/video/cabinet-demo.mp4', /video\/mp4/],
    ['/video/cabinet-demo-poster.jpg', /image\/jpeg/],
  ])('GET %s is a real file', async (url, type) => {
    const res = await request(app).get(url);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(type);
  });

  it('the landing references both files', async () => {
    const res = await request(app).get('/');
    expect(res.text).toContain('src="/video/cabinet-demo.mp4"');
    expect(res.text).toContain('poster="/video/cabinet-demo-poster.jpg"');
  });
});

describe('Self-hosted fonts', () => {
  // Шрифты сайта — с нашего домена, не из Google Fonts (правило 35).
  it('serves woff2 with a year-long immutable cache', async () => {
    const res = await request(app).get('/fonts/geist-v5-cyrillic.woff2');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/woff2/);
    expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('serves the @font-face stylesheet without long caching', async () => {
    const res = await request(app).get('/css/fonts.css');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/css/);
    expect(res.headers['cache-control']).toBe('no-cache');
  });

  it('the landing does not call Google Fonts', async () => {
    const res = await request(app).get('/');
    expect(res.text).not.toContain('fonts.googleapis.com');
    expect(res.text).toContain('/css/fonts.css');
  });
});

describe('Blog listing rendering', () => {
  // This assumes articles.json has at least one article. If it's still empty
  // from Task 0.1, the test is no-op. Once Task 4.1 adds the first article,
  // re-enable.
  it('listing contains rendered blog-card markup (enable after first article)', async () => {
    const res = await request(app).get('/blog');
    expect(res.text).toMatch(/blog-card/);
    expect(res.text).toMatch(/blog-tag-chip/);
    expect(res.text).not.toContain('BLOG-CARDS-PLACEHOLDER');
  });
});
