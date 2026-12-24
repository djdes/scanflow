import { describe, it, expect } from 'vitest';
import path from 'path';
import { applyCopyrightYear, moscowYear } from '../../src/seo/copyrightYear';
import { buildPromoBundleFromDiskSources, computePromoSourceSignature } from '../../src/seo/promoCache';

const publicDir = path.resolve(__dirname, '../../public');
const NEW_YEAR_MSK = new Date('2026-12-31T21:00:00Z'); // 00:00 1 января по Москве

describe('год в копирайте публичных страниц', () => {
  it('меняется по московскому времени, а не по UTC', () => {
    expect(moscowYear(new Date('2026-12-31T20:59:59Z'))).toBe(2026);
    expect(moscowYear(NEW_YEAR_MSK)).toBe(2027);
  });

  it('правит только копирайт, даты в тексте не трогает', () => {
    const html = '<span>&copy; 2026 ScanFlow</span> <p>В 2026 году НДС 22%</p>';
    expect(applyCopyrightYear(html, 2027)).toBe(
      '<span>&copy; 2027 ScanFlow</span> <p>В 2026 году НДС 22%</p>',
    );
  });

  it('главная, блог, статьи и документы выходят с новым годом', () => {
    const b = buildPromoBundleFromDiskSources(publicDir, {}, NEW_YEAR_MSK);
    const pages = [
      b.landingHtml,
      b.blogIndexHtml,
      ...Object.values(b.articlesBySlug).map((a) => a.html),
      ...Object.values(b.legalBySlug).map((l) => l.html),
    ];
    for (const html of pages) {
      expect(html).toContain('&copy; 2027 ScanFlow');
      expect(html).not.toContain('&copy; 2026 ScanFlow');
    }
  });

  it('снимок страниц пересобирается после смены года', () => {
    expect(computePromoSourceSignature(publicDir, {}, NEW_YEAR_MSK)).not.toBe(
      computePromoSourceSignature(publicDir, {}, new Date('2026-12-31T20:00:00Z')),
    );
  });
});
