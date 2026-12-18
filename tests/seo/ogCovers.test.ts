import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/**
 * У каждой статьи блога — своя обложка превью (tools/og-covers/render.mjs).
 * Тест держит три места согласованными: articles.json (ogImage → JSON-LD
 * BlogPosting.image), og:image / twitter:image в HTML статьи и сам PNG.
 * Новая статья без обложки — красный тест: запустить render.mjs <slug>.
 */
const PUB = path.resolve(__dirname, '../../public');
const SITE = 'https://scanflow.ru';
const { articles } = JSON.parse(fs.readFileSync(path.join(PUB, 'blog/articles.json'), 'utf8')) as {
  articles: { slug: string; ogImage: string }[];
};

function pngSize(file: string): { w: number; h: number } {
  const buf = fs.readFileSync(file);
  expect(buf.subarray(1, 4).toString('ascii')).toBe('PNG');
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

function meta(html: string, attr: string, name: string): string | undefined {
  return html.match(new RegExp(`<meta\\s+${attr}="${name}"\\s+content="([^"]*)"`, 'i'))?.[1];
}

describe('обложки превью статей блога', () => {
  it('у каждой статьи своя картинка', () => {
    const images = articles.map((a) => a.ogImage);
    expect(new Set(images).size).toBe(images.length);
  });

  for (const a of articles) {
    it(`${a.slug}: PNG 1200×630, HTML ссылается на него`, () => {
      expect(a.ogImage).toBe(`/og/blog/${a.slug}.png`);
      const file = path.join(PUB, a.ogImage);
      expect(fs.existsSync(file)).toBe(true);
      expect(pngSize(file)).toEqual({ w: 1200, h: 630 });
      // Мессенджеры кешируют превью и плохо берут тяжёлые картинки.
      expect(fs.statSync(file).size).toBeLessThan(300 * 1024);

      const html = fs.readFileSync(path.join(PUB, 'blog', `${a.slug}.html`), 'utf8');
      expect(meta(html, 'property', 'og:image')).toBe(SITE + a.ogImage);
      expect(meta(html, 'name', 'twitter:image')).toBe(SITE + a.ogImage);
    });
  }
});
