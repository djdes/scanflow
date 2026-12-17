import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { buildLlmsTxt, landingDescription, landingFaq, landingLeaflet, landingVideo } from '../../src/seo/llmsTxt';
import type { Article } from '../../src/seo/articles';

const SITE = 'https://scanflow.ru';
const landing = fs.readFileSync(path.resolve(__dirname, '../../public/index.html'), 'utf8');
const article: Article = {
  slug: 'foo', title: 'Статья &amp; заголовок', description: 'Описание\nв две строки',
  tags: ['ocr'], date: '2026-05-11', readingMinutes: 5, ogImage: '/og/default.png',
};

describe('llms.txt', () => {
  it('описание и вопросы берутся с главной', () => {
    expect(landingDescription(landing).length).toBeGreaterThan(40);
    const faq = landingFaq(landing);
    expect(faq.length).toBeGreaterThan(3);
    const txt = buildLlmsTxt(SITE, landing, []);
    expect(txt.startsWith('# ScanFlow\n\n> ')).toBe(true);
    expect(txt).toContain(`> ${landingDescription(landing)}`);
    for (const { q, a } of faq) {
      expect(txt).toContain(`### ${q}`);
      expect(txt).toContain(a);
    }
    expect(txt).not.toContain('## Статьи');
  });

  it('статьи — ссылками в одну строку', () => {
    const txt = buildLlmsTxt(SITE + '/', landing, [article]);
    expect(txt).toContain('- [Статья & заголовок](https://scanflow.ru/blog/foo): Описание в две строки');
  });

  it('главная без описания и разметки — файл всё равно собирается', () => {
    const txt = buildLlmsTxt(SITE, '<html><head></head></html>', []);
    expect(txt.startsWith('# ScanFlow\n\n## Страницы')).toBe(true);
    expect(txt).not.toContain('## Вопросы и ответы');
    expect(txt).not.toContain('## Видеообзор');
    expect(landingFaq('<script type="application/ld+json">{битый</script>')).toEqual([]);
    expect(landingVideo('<script type="application/ld+json">{битый</script>')).toBeNull();
  });

  it('видеообзор и листовка — из блока «Обзор» главной, постоянными адресами файлов', () => {
    const video = landingVideo(landing);
    const leaflet = landingLeaflet(landing);
    expect(video).toMatchObject({ path: '/promo/scanflow-overview.mp4', duration: expect.stringMatching(/^\d+:\d\d$/) });
    expect(leaflet).toMatchObject({ path: '/promo/scanflow-leaflet.pdf', title: 'Листовка в PDF' });
    expect(leaflet?.meta).toMatch(/^2 страницы A4 · [\d,]+ МБ$/);
    for (const p of [video!.path, leaflet!.path]) {
      expect(fs.existsSync(path.resolve(__dirname, '../../public', p.slice(1)))).toBe(true);
    }
    const txt = buildLlmsTxt(SITE, landing, []);
    expect(txt).toContain('## Видеообзор и листовка');
    expect(txt).toContain(`- [${video!.name}](${SITE}/promo/scanflow-overview.mp4): ${video!.description} Длительность ${video!.duration}.`);
    expect(txt).toContain(`- [Листовка в PDF](${SITE}/promo/scanflow-leaflet.pdf): ${leaflet!.meta}`);
    expect(txt).not.toContain('?v=');
  });

  it('ссылки ведут только на свой сайт', () => {
    const txt = buildLlmsTxt(SITE, landing, [article]);
    for (const m of txt.matchAll(/\]\((https?:\/\/[^)]+)\)/g)) expect(m[1].startsWith(SITE + '/')).toBe(true);
  });
});
