import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Google показывает в выдаче и Discover крупную картинку страницы только при
// max-image-preview:large; без директивы — маленькая миниатюра. Новая статья
// блога, скопированная со старой без директивы, — регрессия.
const publicDir = path.resolve(__dirname, '../../public');
const pages = [
  'index.html',
  ...fs.readdirSync(path.join(publicDir, 'blog'))
    .filter((f) => f.endsWith('.html'))
    .map((f) => path.join('blog', f)),
];

describe('max-image-preview:large на индексируемых страницах', () => {
  it.each(pages)('%s', (page) => {
    const html = fs.readFileSync(path.join(publicDir, page), 'utf8');
    const robots = html.match(/<meta name="robots" content="([^"]+)">/)?.[1] ?? '';
    expect(robots).toContain('max-image-preview:large');
    expect(robots).not.toContain('noindex');
  });

  it('404 остаётся noindex', () => {
    const html = fs.readFileSync(path.join(publicDir, '404.html'), 'utf8');
    expect(html).toContain('<meta name="robots" content="noindex">');
  });
});
