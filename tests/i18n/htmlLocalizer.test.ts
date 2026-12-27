import { describe, expect, it } from 'vitest';
import { extractHtmlCatalog, localizePublicHtml, textKey } from '../../src/i18n/htmlLocalizer';

describe('htmlLocalizer', () => {
  it('extracts Cyrillic text and translatable attrs while skipping script/style/code/data-no-translate', () => {
    const html = `<!doctype html><html lang="ru"><head><meta property="og:title" content="Привет мир"><style>.a{content:"Скрыть"}</style></head><body><h1>Заголовок</h1><p data-no-translate>Не трогать</p><input placeholder="Введите email"><code>Код</code><script>const x="Нет";</script></body></html>`;
    const catalog = extractHtmlCatalog(html, 'landing');
    const values = Object.values(catalog);
    expect(values).toContain('Привет мир');
    expect(values).toContain('Заголовок');
    expect(values).toContain('Введите email');
    expect(values).not.toContain('Не трогать');
    expect(values).not.toContain('Код');
    expect(values).not.toContain('Нет');
    expect(values).not.toContain('Скрыть');
  });

  it('applies translations, hreflang, canonical, noindex, and language switcher without mutating source', () => {
    const src = `<!doctype html><html lang="ru"><head><link rel="canonical" href="https://scanflow.ru/"><meta property="og:url" content="https://scanflow.ru/"><meta property="og:locale" content="ru_RU"><meta property="og:title" content="Привет"></head><body><div class="header-actions"><a href="/blog">Блог</a></div><div class="footer-bottom"><p>Права</p></div></body></html>`;
    const tr = {
      [textKey('landing', 'Привет')]: 'Hello',
      [textKey('landing', 'Блог')]: 'Blog',
      [textKey('landing', 'Права')]: 'Rights',
    };
    const outEn = localizePublicHtml({
      html: src,
      scope: 'landing',
      locale: 'en',
      basePath: '/',
      translations: tr,
      hiddenLocales: ['tg'],
      clientMessages: { 'language.label': 'Language' },
    });
    expect(outEn).toContain('<html lang="en"');
    expect(outEn).toContain('content="en_GB"');
    expect(outEn).toContain('href="https://scanflow.ru/en"');
    expect(outEn).toContain('hreflang="x-default"');
    expect(outEn).toContain('href="/en/blog"');
    expect(outEn).toContain('>Blog<');
    expect(outEn).toContain('data-sf-lang-switch');
    expect(outEn).not.toContain('noindex, follow');
    expect(outEn).not.toContain('data-sf-lang-pick="tg"');

    const outEs = localizePublicHtml({
      html: src,
      scope: 'landing',
      locale: 'es',
      basePath: '/',
      translations: tr,
    });
    expect(outEs).toContain('<meta name="robots" content="noindex, follow">');
  });
});
