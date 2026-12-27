import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, afterEach } from 'vitest';
import { renderOgPng } from '../../src/seo/ogImage';
import { buildRssXml } from '../../src/seo/rss';
import { buildLocalizedLlmsTxt } from '../../src/seo/llmsTxt';
import { buildRegionalPageHtml, REGIONAL_PAGES } from '../../src/seo/regionalPages';
import { extractVttCatalog, renderLocalizedVtt } from '../../src/i18n/vtt';
import { textKey } from '../../src/i18n/htmlLocalizer';
import { clearMergedCatalogCache, writeTranslationOverridesSnapshot } from '../../src/translations/snapshots';
import type { Article } from '../../src/seo/articles';

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-media-test-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearMergedCatalogCache();
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('localized media, OG PNG, RSS, llms.txt, VTT & CIS regional pages', () => {
  it('generates a valid cached PNG OG card via sharp', async () => {
    const cacheDir = makeTmpDir();
    const buf = await renderOgPng({
      locale: 'en',
      slug: 'landing',
      eyebrow: 'ScanFlow',
      title: 'Invoices to 1C without manual entry',
      subtitle: 'OCR recognition in 30 seconds with total verification',
      urlLabel: 'scanflow.ru/en',
    }, cacheDir);
    // PNG magic signature: 89 50 4E 47
    expect(buf.length).toBeGreaterThan(2000);
    expect(buf[0]).toBe(0x89);
    expect(buf[1]).toBe(0x50);
    expect(buf[2]).toBe(0x4e);
    expect(buf[3]).toBe(0x47);
    const cachedFiles = fs.readdirSync(path.join(cacheDir, 'og'));
    expect(cachedFiles.some((f) => f.endsWith('.png'))).toBe(true);
  });

  it('builds localized RSS 2.0 feed for non-Russian locale', () => {
    const art: Article = {
      slug: 'test-post',
      title: 'Тестовая статья',
      description: 'Описание статьи',
      tags: ['OCR'],
      date: '2026-10-01',
      readingMinutes: 4,
      ogImage: '/og/default.png',
    };
    const translations: Record<string, string> = {
      [textKey('blogIndex', 'Блог ScanFlow')]: 'ScanFlow Blog',
      [textKey('blog.test-post', 'Тестовая статья')]: 'Test Article',
      [textKey('blog.test-post', 'Описание статьи')]: 'Article Description',
    };
    const xml = buildRssXml('https://scanflow.ru', [art], 'en', translations);
    expect(xml).toContain('<language>en</language>');
    expect(xml).toContain('<title>ScanFlow Blog</title>');
    expect(xml).toContain('<title>Test Article</title>');
    expect(xml).toContain('https://scanflow.ru/en/blog/test-post');
    expect(xml).toContain('https://scanflow.ru/en/blog/rss.xml');
  });

  it('builds localized llms.txt including regional pages and localized URLs', () => {
    const html = '<html><head><meta name="description" content="ScanFlow OCR for 1C"></head><body></body></html>';
    const txt = buildLocalizedLlmsTxt('https://scanflow.ru', html, [], 'en', {});
    expect(txt).toContain('# ScanFlow (English)');
    expect(txt).toContain('https://scanflow.ru/en/blog');
    expect(txt).toContain('https://scanflow.ru/en/blog/rss.xml');
    expect(txt).toContain('https://scanflow.ru/en/solutions/kazakhstan-1c-esf');
  });

  it('extracts and localizes WebVTT cues from public/promo/scanflow-overview.vtt', () => {
    const publicDir = path.resolve(process.cwd(), 'public');
    const catalog = extractVttCatalog(publicDir);
    expect(Object.keys(catalog).length).toBeGreaterThanOrEqual(15);
    expect(catalog['vtt.cue_1']).toContain('Накладные');

    const cacheDir = makeTmpDir();
    writeTranslationOverridesSnapshot('en', {
      'vtt.cue_1': 'Invoices in 1C without manual entry.',
    }, cacheDir);
    const vtt = renderLocalizedVtt('en', publicDir, cacheDir);
    expect(vtt).toContain('WEBVTT');
    expect(vtt).toContain('Invoices in 1C without manual entry.');
  });

  it('builds semantic HTML with JSON-LD for every CIS regional page', () => {
    expect(REGIONAL_PAGES.length).toBeGreaterThanOrEqual(3);
    for (const p of REGIONAL_PAGES) {
      const html = buildRegionalPageHtml(p);
      expect(html).toContain(`<link rel="canonical" href="https://scanflow.ru/solutions/${p.slug}">`);
      expect(html).toContain('"@type":"SoftwareApplication"');
      expect(html).toContain('"@type":"FAQPage"');
    }
  });
});
