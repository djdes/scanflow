import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  DEFAULT_LOCALE,
  FORMAT_LOCALES,
  formatDate,
  LANGUAGES,
  LOCALE_CURRENCY,
  LOCALE_NAMES,
  OG_LOCALES,
  offeredLocales,
  type Locale,
} from './locales';
import { localizedHref, siteLanguageAlternates } from './siteLocale';
import { loadArticles } from '../seo/articles';

/**
 * Детерминированный экстрактор и локализатор HTML (по аналогии с kb.* в WeSetup):
 * ключи имеют вид `<scope>.<sha256(ruText).slice(0, 10)>`.
 *
 * Исходный `public/index.html` на диске НЕ изменяется (`tests/seo/promoOverview.test.ts`
 * проверяет его побайтово): локализация, hreflang, canonical, noindex и переключатель
 * языков подставляются на этапе выдачи/сборки снимка.
 */

const CYRILLIC = /[А-Яа-яЁё]/;
const SKIP_TAGS = new Set(['script', 'style', 'svg', 'code', 'pre', 'noscript', 'template']);
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
const TRANSLATABLE_ATTRS = new Set(['aria-label', 'placeholder', 'title', 'data-tip', 'alt']);

export function textKey(scope: string, russian: string): string {
  return `${scope}.${crypto.createHash('sha256').update(russian).digest('hex').slice(0, 10)}`;
}

export function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&laquo;/gi, '«')
    .replace(/&raquo;/gi, '»')
    .replace(/&ndash;|&#8211;/gi, '–')
    .replace(/&mdash;|&#8212;/gi, '—')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

export function escapeHtmlText(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function escapeHtmlAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function normalizeForKey(raw: string): string {
  return decodeHtmlEntities(raw).replace(/\s+/g, ' ').trim();
}

function isTranslatableMeta(tagName: string, attrs: string): boolean {
  if (tagName !== 'meta') return false;
  return /\b(?:name="(?:description|twitter:title|twitter:description)"|property="(?:og:title|og:description)")/i.test(attrs);
}

/** Проходит HTML по токенам (комментарии, теги, текст), сохраняя точную структуру. */
function transformHtml(
  html: string,
  onText: (raw: string) => string,
  onTag: (tagName: string, rawAttrs: string, selfClosing: boolean) => string,
): string {
  const out: string[] = [];
  const skipStack: string[] = [];
  let noTranslateDepth = 0;
  const openStack: Array<{ tag: string; noTranslate: boolean }> = [];

  let i = 0;
  const len = html.length;
  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      const text = html.slice(i);
      out.push(skipStack.length === 0 && noTranslateDepth === 0 ? onText(text) : text);
      break;
    }
    if (lt > i) {
      const text = html.slice(i, lt);
      out.push(skipStack.length === 0 && noTranslateDepth === 0 ? onText(text) : text);
    }

    // HTML comment
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      const stop = end === -1 ? len : end + 3;
      out.push(html.slice(lt, stop));
      i = stop;
      continue;
    }

    // Doctype / PI
    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const end = html.indexOf('>', lt + 2);
      const stop = end === -1 ? len : end + 1;
      out.push(html.slice(lt, stop));
      i = stop;
      continue;
    }

    // Find tag end respecting quoted attribute values
    let gt = lt + 1;
    let quote: string | null = null;
    while (gt < len) {
      const ch = html[gt];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      gt++;
    }
    if (gt >= len) {
      out.push(html.slice(lt));
      break;
    }

    const token = html.slice(lt, gt + 1);
    i = gt + 1;

    // Closing tag
    if (token[1] === '/') {
      const nameMatch = /^<\/([a-zA-Z][a-zA-Z0-9:-]*)/.exec(token);
      const name = nameMatch ? nameMatch[1].toLowerCase() : '';
      if (skipStack.length && skipStack[skipStack.length - 1] === name) {
        skipStack.pop();
      }
      for (let s = openStack.length - 1; s >= 0; s--) {
        if (openStack[s].tag === name) {
          const [removed] = openStack.splice(s, 1);
          if (removed.noTranslate) noTranslateDepth = Math.max(0, noTranslateDepth - 1);
          break;
        }
      }
      out.push(token);
      continue;
    }

    // Opening or self-closing tag
    const openMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)([\s\S]*?)(\/?)>$/.exec(token);
    if (!openMatch) {
      out.push(token);
      continue;
    }
    const tagName = openMatch[1].toLowerCase();
    const rawAttrs = openMatch[2];
    const selfClosing = openMatch[3] === '/' || VOID_TAGS.has(tagName);

    const hasNoTranslate = /\bdata-no-translate\b/i.test(rawAttrs);
    const inSkipped = skipStack.length > 0;
    const inNoTranslate = noTranslateDepth > 0 || hasNoTranslate;

    if (!inSkipped && !inNoTranslate) {
      out.push(onTag(tagName, rawAttrs, selfClosing));
    } else {
      out.push(token);
    }

    if (!selfClosing) {
      if (SKIP_TAGS.has(tagName)) {
        skipStack.push(tagName);
      }
      openStack.push({ tag: tagName, noTranslate: hasNoTranslate });
      if (hasNoTranslate) noTranslateDepth++;
    }
  }

  return out.join('');
}

const ATTR_RE = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*("([^"]*)"|'([^']*)')/g;

const JSON_LD_RE = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
const JSON_LD_TEXT_KEYS = new Set(['name', 'headline', 'description', 'text', 'slogan', 'alternateName']);
const JSON_LD_URL_KEYS = new Set(['url', '@id', 'item']);

function walkJsonLdExtract(node: unknown, onText: (s: string) => void): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkJsonLdExtract(item, onText);
    return;
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (typeof v === 'string' && JSON_LD_TEXT_KEYS.has(k)) {
      onText(v);
    } else if (v && typeof v === 'object') {
      walkJsonLdExtract(v, onText);
    }
  }
}

function walkJsonLdLocalize(
  node: unknown,
  locale: Locale,
  siteUrl: string,
  lookup: (clean: string) => string | undefined,
): unknown {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((item) => walkJsonLdLocalize(item, locale, siteUrl, lookup));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === 'inLanguage' && typeof v === 'string') {
      out[k] = locale;
    } else if (typeof v === 'string' && JSON_LD_TEXT_KEYS.has(k)) {
      const clean = normalizeForKey(v);
      const tr = clean && CYRILLIC.test(clean) ? lookup(clean) : undefined;
      out[k] = tr || v;
    } else if (typeof v === 'string' && JSON_LD_URL_KEYS.has(k) && v.startsWith(siteUrl)) {
      const rel = v.slice(siteUrl.length) || '/';
      out[k] = `${siteUrl}${localizedHref(rel, locale)}`;
    } else if (v && typeof v === 'object') {
      out[k] = walkJsonLdLocalize(v, locale, siteUrl, lookup);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function localizeJsonLdBlocks(
  html: string,
  scope: string,
  locale: Locale,
  siteUrl: string,
  translations: Readonly<Record<string, string>>,
): string {
  const lookup = (clean: string): string | undefined => {
    const direct = translations[textKey(scope, clean)];
    if (direct) return direct;
    if (scope !== 'blogIndex') {
      const fromBlog = translations[textKey('blogIndex', clean)];
      if (fromBlog) return fromBlog;
    }
    return undefined;
  };
  return html.replace(JSON_LD_RE, (full, body: string) => {
    try {
      const parsed = JSON.parse(body) as unknown;
      const localized = walkJsonLdLocalize(parsed, locale, siteUrl, lookup);
      const serialized = JSON.stringify(localized)
        .replace(/</g, '\\u003c')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
      return `<script type="application/ld+json">${serialized}</script>`;
    } catch {
      return full;
    }
  });
}

/** Извлекает переводимые строки HTML (включая текстовые поля JSON-LD) в плоский словарь `<scope>.<hash>` → русский текст. */
export function extractHtmlCatalog(html: string, scope: string): Record<string, string> {
  const catalog: Record<string, string> = {};
  const record = (raw: string) => {
    const clean = normalizeForKey(raw);
    if (clean && CYRILLIC.test(clean)) {
      catalog[textKey(scope, clean)] = clean;
    }
  };

  transformHtml(
    html,
    (raw) => {
      record(raw);
      return raw;
    },
    (tagName, rawAttrs) => {
      const metaTranslatable = isTranslatableMeta(tagName, rawAttrs);
      ATTR_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = ATTR_RE.exec(rawAttrs)) !== null) {
        const attrName = m[1].toLowerCase();
        const attrVal = m[3] ?? m[4] ?? '';
        if (TRANSLATABLE_ATTRS.has(attrName) || (metaTranslatable && attrName === 'content')) {
          record(attrVal);
        }
      }
      return '';
    },
  );

  JSON_LD_RE.lastIndex = 0;
  let jm: RegExpExecArray | null;
  while ((jm = JSON_LD_RE.exec(html)) !== null) {
    try {
      walkJsonLdExtract(JSON.parse(jm[1]), record);
    } catch {
      // невалидный JSON-LD пропускаем
    }
  }
  return catalog;
}

/**
 * Собирает полный каталог всех HTML-страниц ScanFlow в `publicDir`.
 */
export function extractSiteHtmlCatalogs(
  publicDir: string = path.resolve(process.cwd(), 'public'),
): Record<string, string> {
  const out: Record<string, string> = {};
  const read = (rel: string): string => {
    try {
      return fs.readFileSync(path.join(publicDir, rel), 'utf8');
    } catch {
      return '';
    }
  };

  Object.assign(out, extractHtmlCatalog(read('index.html'), 'landing'));
  Object.assign(out, extractHtmlCatalog(read('blog/index.html'), 'blogIndex'));
  Object.assign(out, extractHtmlCatalog(read('404.html'), 'error404'));
  Object.assign(out, extractHtmlCatalog(read('app.html'), 'appHtml'));
  Object.assign(out, extractHtmlCatalog(read('mobile.html'), 'mobileHtml'));

  const articles = loadArticles(path.join(publicDir, 'blog', 'articles.json'));
  for (const a of articles) {
    const scope = `blog.${a.slug}`;
    for (const field of [a.title, a.description]) {
      const clean = field.replace(/\s+/g, ' ').trim();
      if (clean && CYRILLIC.test(clean)) out[textKey(scope, clean)] = clean;
    }
    const html = read(`blog/${a.slug}.html`);
    if (html) Object.assign(out, extractHtmlCatalog(html, scope));
  }

  for (const slug of ['privacy', 'consent', 'terms']) {
    const html = read(`legal/${slug}.html`);
    if (html) Object.assign(out, extractHtmlCatalog(html, `legal.${slug}`));
  }

  // Также общие подписи тегов блога (src/seo/blogRender.ts)
  for (const label of ['OCR', '1С:УНФ', 'Сбер', 'ТОРГ-12', 'Контрагенты', 'Многостраничные', 'все', 'мин']) {
    if (CYRILLIC.test(label)) out[textKey('blogIndex', label)] = label;
  }

  return out;
}

/** Применяет словарь переводов (цепочка: locale → fallback → ru) к HTML-строке. */
export function translateHtml(
  html: string,
  scope: string,
  translations: Readonly<Record<string, string>>,
  basePath?: string,
  locale?: Locale,
): string {
  const lookup = (clean: string): string | undefined => {
    const direct = translations[textKey(scope, clean)];
    if (direct) return direct;
    // Позволяет переиспользовать перевод заголовка/описания/тегов блога между listing и landing
    if (scope !== 'blogIndex') {
      const fromBlogIndex = translations[textKey('blogIndex', clean)];
      if (fromBlogIndex) return fromBlogIndex;
    }
    return undefined;
  };

  return transformHtml(
    html,
    (raw) => {
      const clean = normalizeForKey(raw);
      if (!clean || !CYRILLIC.test(clean)) return raw;
      const tr = lookup(clean);
      if (!tr || tr === clean) return raw;
      const lead = raw.match(/^\s*/)?.[0] ?? '';
      const trail = raw.match(/\s*$/)?.[0] ?? '';
      return `${lead}${escapeHtmlText(tr)}${trail}`;
    },
    (tagName, rawAttrs, selfClosing) => {
      const metaTranslatable = isTranslatableMeta(tagName, rawAttrs);
      const nextAttrs = rawAttrs.replace(ATTR_RE, (full, name: string, _quoted: string, dq: string | undefined, sq: string | undefined) => {
        const lower = name.toLowerCase();
        const val = dq ?? sq ?? '';
        const q = dq !== undefined ? '"' : "'";
        if (lower === 'href' && locale && basePath !== undefined && tagName === 'a') {
          return `${name}=${q}${escapeHtmlAttr(localizedHref(val, locale))}${q}`;
        }
        if (TRANSLATABLE_ATTRS.has(lower) || (metaTranslatable && lower === 'content')) {
          const clean = normalizeForKey(val);
          if (clean && CYRILLIC.test(clean)) {
            const tr = lookup(clean);
            if (tr && tr !== clean) {
              return `${name}=${q}${escapeHtmlAttr(tr)}${q}`;
            }
          }
        }
        return full;
      });
      return `<${tagName}${nextAttrs}${selfClosing ? '/' : ''}>`;
    },
  );
}

/** Строит разметку выпадающего переключателя языков для шапки/подвала публичных страниц. */
export function renderLanguageSwitcherHtml(
  locale: Locale,
  basePath: string,
  hiddenLocales: readonly Locale[] = [],
  variant: 'header' | 'footer' = 'header',
  label: string = 'Язык',
): string {
  const list = offeredLocales(locale, hiddenLocales);
  if (list.length < 2) return '';
  const items = list.map((code) => {
    const href = localizedHref(basePath, code);
    const active = code === locale;
    return `<a href="${escapeHtmlAttr(href)}" hreflang="${code}" lang="${code}" class="sf-lang__item${active ? ' is-active' : ''}" data-sf-lang-pick="${code}"${active ? ' aria-current="page"' : ''}><span>${escapeHtmlText(LOCALE_NAMES[code])}</span><span class="sf-lang__code">${code.toUpperCase()}</span></a>`;
  }).join('');
  return `<div class="sf-lang sf-lang--${variant}" data-sf-lang-switch data-no-translate>`
    + `<button type="button" class="sf-lang__btn" aria-haspopup="menu" aria-expanded="false" aria-label="${escapeHtmlAttr(`${label}: ${LOCALE_NAMES[locale]}`)}">`
    + `<svg class="sf-lang__icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>`
    + `<span class="sf-lang__current">${locale.toUpperCase()}</span>`
    + `<svg class="sf-lang__chev" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`
    + `</button>`
    + `<div class="sf-lang__menu" role="menu" hidden>${items}</div>`
    + `</div>`;
}

export interface LocalizePublicHtmlOptions {
  html: string;
  scope: string;
  locale: Locale;
  basePath: string;
  siteUrl?: string;
  translations?: Readonly<Record<string, string>>;
  hiddenLocales?: readonly Locale[];
  clientMessages?: Readonly<Record<string, string>>;
}

function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

/**
 * Полная локализация публичной HTML-страницы (главная, блог, статья, правовой документ):
 * - `<html lang>`, `og:locale`, `canonical`, `og:url`
 * - `hreflang` ссылки для индексируемых языков + `x-default`
 * - `<meta name="robots" content="noindex, follow">` для неиндексируемых языков
 * - перевод текстов и атрибутов по словарю (если `translations` содержит строки)
 * - локализация внутренних публичных ссылок
 * - подключение `/css/i18n.css`, `window.SF_I18N_BOOT`, `/js/i18n.js`
 * - переключатели языков в шапке и подвале
 */
export function localizePublicHtml(opts: LocalizePublicHtmlOptions): string {
  const siteUrl = (opts.siteUrl ?? 'https://scanflow.ru').replace(/\/+$/, '');
  const locale = opts.locale;
  const translations = opts.translations ?? {};
  const hidden = opts.hiddenLocales ?? [];
  const indexed = LANGUAGES[locale].indexed;
  const canonicalUrl = `${siteUrl}${localizedHref(opts.basePath, locale)}`;

  let html = opts.html;

  // 1. Перевод текстовых узлов/атрибутов, JSON-LD, дат <time datetime="YYYY-MM-DD"> и ссылок
  const hasTranslations = Object.keys(translations).length > 0;
  if (hasTranslations || locale !== DEFAULT_LOCALE) {
    html = translateHtml(html, opts.scope, translations, opts.basePath, locale);
    html = localizeJsonLdBlocks(html, opts.scope, locale, siteUrl, translations);
  }
  if (locale !== DEFAULT_LOCALE) {
    html = html.replace(
      /<time\b([^>]*\bdatetime="(\d{4}-\d{2}-\d{2})"[^>]*)>([^<]*)<\/time>/gi,
      (_m, attrs: string, iso: string) => `<time${attrs}>${escapeHtmlText(formatDate(locale, `${iso}T12:00:00Z`))}</time>`,
    );
    const minWord = opts.clientMessages?.['notify.blog.min'];
    if (minWord && minWord !== 'мин') {
      html = html.replace(/(<\/b>\s*)мин(\s*·)/g, `$1${escapeHtmlText(minWord)}$2`);
    }

    // Локализованные OG-картинки (SVG → Sharp PNG на сервере)
    let ogUrl = `${siteUrl}/og/${locale}/landing.png`;
    if (opts.scope.startsWith('blog.')) {
      ogUrl = `${siteUrl}/og/${locale}/blog/${opts.scope.slice('blog.'.length)}.png`;
    } else if (opts.scope.startsWith('regional.')) {
      ogUrl = `${siteUrl}/og/${locale}/solutions-${opts.scope.slice('regional.'.length)}.png`;
    }
    html = html.replace(
      /<meta\s+property="og:image"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:image" content="${escapeHtmlAttr(ogUrl)}">`,
    );
    html = html.replace(
      /<meta\s+name="twitter:image"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="twitter:image" content="${escapeHtmlAttr(ogUrl)}">`,
    );

    // Локализованная RSS-лента, субтитры видеообзора и печатная листовка
    html = html.replace(
      /(<link\s+rel="alternate"\s+type="application\/rss\+xml"[^>]*\bhref=")[^"]*(")/i,
      `$1${escapeHtmlAttr(`${siteUrl}${localizedHref('/blog/rss.xml', locale)}`)}$2`,
    );
    html = html.replace(
      /<track\b([^>]*)\bsrc="\/promo\/scanflow-overview\.vtt(?:\?[^"]*)?"([^>]*)>/i,
      (_m, before: string, after: string) => {
        const mergedAttrs = `${before}${after}`
          .replace(/\bsrclang="[^"]*"/i, `srclang="${locale}"`)
          .replace(/\blabel="[^"]*"/i, `label="${escapeHtmlAttr(LOCALE_NAMES[locale])}"`);
        return `<track src="/promo/scanflow-overview.${locale}.vtt"${mergedAttrs}>`;
      },
    );
    html = html.replace(
      /(<a\s+class="overview__leaflet"\s+href=")\/promo\/scanflow-leaflet\.pdf(?:\?[^"]*)?(")/i,
      `$1/promo/scanflow-leaflet.${locale}.html$2`,
    );
  }

  // 2. <html lang="...">
  html = html.replace(/<html\s+lang="[^"]*"/i, `<html lang="${locale}"`);

  // 3. og:locale
  html = html.replace(
    /<meta\s+property="og:locale"\s+content="[^"]*"\s*\/?>/i,
    `<meta property="og:locale" content="${OG_LOCALES[locale]}">`,
  );

  // 4. canonical & og:url
  html = html.replace(
    /<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/i,
    `<link rel="canonical" href="${escapeHtmlAttr(canonicalUrl)}">`,
  );
  html = html.replace(
    /<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i,
    `<meta property="og:url" content="${escapeHtmlAttr(canonicalUrl)}">`,
  );

  // 5. robots noindex для неиндексируемых языков
  if (!indexed) {
    if (/<meta\s+name="robots"\s+content="[^"]*"\s*\/?>/i.test(html)) {
      html = html.replace(
        /<meta\s+name="robots"\s+content="[^"]*"\s*\/?>/i,
        '<meta name="robots" content="noindex, follow">',
      );
    } else {
      html = html.replace('</head>', '  <meta name="robots" content="noindex, follow">\n</head>');
    }
  }

  // 6. hreflang alternate ссылки + css + boot-данные для клиентского рантайма
  const alternates = siteLanguageAlternates(opts.basePath, siteUrl);
  const hreflangTags = Object.entries(alternates)
    .map(([lang, href]) => `  <link rel="alternate" hreflang="${escapeHtmlAttr(lang)}" href="${escapeHtmlAttr(href)}">`)
    .join('\n');
  const boot = {
    mode: 'public',
    locale,
    basePath: opts.basePath,
    format: FORMAT_LOCALES[locale],
    currency: LOCALE_CURRENCY[locale],
    offered: offeredLocales(locale, hidden),
    names: Object.fromEntries(offeredLocales(locale, hidden).map(c => [c, LOCALE_NAMES[c]])),
    messages: opts.clientMessages ?? {},
  };
  const headInject = [
    hreflangTags,
    '  <link rel="stylesheet" href="/css/i18n.css">',
    `  <script>window.SF_I18N_BOOT=${safeJsonForScript(boot)};</script>`,
  ].join('\n');
  if (!html.includes('href="/css/i18n.css"')) {
    html = html.replace('</head>', `${headInject}\n</head>`);
  }

  // 7. Переключатели языков в шапке и подвале
  const langLabel = opts.clientMessages?.['language.label'] || 'Язык';
  const headerSwitcher = renderLanguageSwitcherHtml(locale, opts.basePath, hidden, 'header', langLabel);
  if (headerSwitcher && !html.includes('data-sf-lang-switch')) {
    if (/<div class="header-actions">/i.test(html)) {
      html = html.replace(
        /(<div class="header-actions">)/i,
        `$1\n        ${headerSwitcher}`,
      );
    } else if (/<\/nav>/i.test(html)) {
      html = html.replace(/(<\/nav>)/i, `${headerSwitcher}\n      $1`);
    }
    const footerSwitcher = renderLanguageSwitcherHtml(locale, opts.basePath, hidden, 'footer', langLabel);
    html = html.replace(
      /(<div class="footer-bottom">[\s\S]*?)(<\/div>)/i,
      `$1  ${footerSwitcher}\n      $2`,
    );
  }

  // 8. Подключение клиентского скрипта /js/i18n.js перед landing.js (или перед </body>)
  if (!html.includes('/js/i18n.js')) {
    const tag = '<script src="/js/i18n.js"></script>';
    if (html.includes('<script src="/js/landing.js"></script>')) {
      html = html.replace('<script src="/js/landing.js"></script>', `${tag}\n  <script src="/js/landing.js"></script>`);
    } else {
      html = html.replace('</body>', `  ${tag}\n</body>`);
    }
  }

  return html;
}
