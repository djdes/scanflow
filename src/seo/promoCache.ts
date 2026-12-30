import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { loadArticles, Article } from './articles';
import { buildSitemapXml } from './sitemap';
import { buildRssXml, injectRssAlternateLink } from './rss';
import { renderListingHtml, renderPreviewHtml } from './blogRender';
import { LEGAL_PAGES, LegalPage, legalOperator, renderLegalPage } from '../legal/documents';
import { applyHeroVariants, injectSiteConfig, siteConfig } from './siteConfig';
import { injectArticleJsonLd } from './articleSchema';
import { buildLlmsTxt, buildLocalizedLlmsTxt, landingDescription, landingFaq } from './llmsTxt';
import { buildRegionalPageHtml, findRegionalPage } from './regionalPages';
import { type OgCardInput } from './ogImage';
import {
  buildArticleMarkdown,
  buildBlogIndexMarkdown,
  buildLandingMarkdown,
  buildLegalMarkdown,
  buildLlmsFullTxt,
  ensureMainContentId,
  htmlProseToMarkdown,
  injectMarkdownAlternateLink,
} from './promoMarkdown';
import { DEFAULT_LOCALE, type Locale } from '../i18n/locales';
import { localizePublicHtml } from '../i18n/htmlLocalizer';
import { localizedHref } from '../i18n/siteLocale';
import {
  getMergedCatalog,
  hiddenLocalesStamp,
  localeOverridesStamp,
  pickClientMessages,
  readHiddenLocalesSnapshot,
} from '../translations/snapshots';

const SITE = 'https://scanflow.ru';
const DATASET_NAME = 'promo-bundle';
/**
 * Версия формата снимка: входит в подпись. Меняйте при любой правке сборки
 * (новое поле, новая вставка в <head>), иначе снимок, собранный прежним кодом
 * при тех же файлах public/, отдавался бы и дальше.
 */
const BUNDLE_FORMAT = 8; // 8: состояние входа в <head> до первой отрисовки лендинга.

export interface ScanflowPromoBundle {
  landingHtml: string;
  landingMarkdown: string;
  blogIndexHtml: string;
  blogIndexMarkdown: string;
  articlesBySlug: Record<string, {
    article: Article;
    html: string;
    markdown: string;
  }>;
  legalBySlug: Record<LegalPage, {
    html: string;
    markdown: string;
  }>;
  sitemapXml: string;
  rssXml: string;
  llmsTxt: string;
  llmsFullTxt: string;
}

export interface PromoSnapshotEnvelope<T> {
  version: 1;
  dataset: string;
  generatedAt: string;
  sourceSignature: string;
  data: T;
}

/**
 * Каталог файловых JSON-снапшотов ScanFlow:
 * 1) PROMO_CACHE_DIR (для тестов и ручного переопределения)
 * 2) data/promo-cache (каталог data/ исключён из rsync --delete в deploy.yml и из git)
 */
export function resolvePromoCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = (env.PROMO_CACHE_DIR || '').trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.resolve(process.cwd(), 'data', 'promo-cache');
}

export function resolvePromoBundlePath(cacheDir?: string): string {
  const root = path.resolve(cacheDir || resolvePromoCacheDir());
  const target = path.resolve(root, `${DATASET_NAME}.json`);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (!target.startsWith(prefix)) {
    throw new Error('Snapshot path escaped promo cache directory');
  }
  return target;
}

function statStamp(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return 'missing';
  }
}

export function computePromoSourceSignature(
  publicDir: string = path.resolve(process.cwd(), 'public'),
  env: NodeJS.ProcessEnv = process.env
): string {
  const h = crypto.createHash('sha256');
  h.update(`format:${BUNDLE_FORMAT}`);
  h.update(JSON.stringify(siteConfig(env)));
  h.update(JSON.stringify(legalOperator(env)));
  h.update(statStamp(path.join(publicDir, 'index.html')));
  h.update(statStamp(path.join(publicDir, 'blog', 'articles.json')));
  h.update(statStamp(path.join(publicDir, 'blog', 'index.html')));

  try {
    const blogFiles = fs.readdirSync(path.join(publicDir, 'blog'))
      .filter((f) => f.endsWith('.html'))
      .sort();
    for (const f of blogFiles) {
      h.update(f + ':' + statStamp(path.join(publicDir, 'blog', f)));
    }
  } catch {
    // ignore missing blog dir
  }

  for (const slug of LEGAL_PAGES) {
    h.update(slug + ':' + statStamp(path.join(publicDir, 'legal', `${slug}.html`)));
  }

  return h.digest('hex').slice(0, 24);
}

// Только выбор начального вида. Ключ не вставляется в HTML, один и тот же
// кешированный документ подходит гостю и вошедшему пользователю.
const ENTRY_SCRIPT = `<script>
  (function () {
    var root = document.documentElement;
    if ((history.state && history.state.sfLogin) || new URLSearchParams(location.search).get('login') === '1' || /^#\\/[a-z0-9]/i.test(location.hash)) {
      root.classList.add('sf-login-entry');
    }
    try {
      if (localStorage.getItem('apiKey') || sessionStorage.getItem('apiKey')) root.classList.add('sf-known');
    } catch (e) {}
  })();
</script>`;

export function buildPromoBundleFromDiskSources(
  publicDir: string = path.resolve(process.cwd(), 'public'),
  env: NodeJS.ProcessEnv = process.env
): ScanflowPromoBundle {
  const cfg = siteConfig(env);
  const operator = legalOperator(env);
  const articles = loadArticles(path.join(publicDir, 'blog', 'articles.json'));

  const rawLanding = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const withPreview = (renderPreviewHtml(rawLanding, articles) || rawLanding)
    .replace('</head>', ENTRY_SCRIPT + '\n</head>');
  const landingHtml = injectMarkdownAlternateLink(
    ensureMainContentId(applyHeroVariants(injectSiteConfig(withPreview, cfg), cfg)),
    `${SITE}/index.md`
  );
  const landingMarkdown = buildLandingMarkdown(rawLanding, articles);

  const rawBlogListing = fs.readFileSync(path.join(publicDir, 'blog', 'index.html'), 'utf8');
  const blogIndexHtml = injectMarkdownAlternateLink(
    injectRssAlternateLink(
      ensureMainContentId(injectSiteConfig(renderListingHtml(rawBlogListing, articles), cfg)),
      SITE
    ),
    `${SITE}/blog.md`
  );
  const blogIndexMarkdown = buildBlogIndexMarkdown(articles);

  const articlesBySlug: ScanflowPromoBundle['articlesBySlug'] = {};
  const articlesMdOrdered: Array<{ slug: string; markdown: string }> = [];

  for (const article of articles) {
    const file = path.join(publicDir, 'blog', `${article.slug}.html`);
    if (!fs.existsSync(file)) continue;
    const rawArticleHtml = fs.readFileSync(file, 'utf8');
    const renderedArticleHtml = injectMarkdownAlternateLink(
      injectRssAlternateLink(
        ensureMainContentId(
          injectSiteConfig(injectArticleJsonLd(rawArticleHtml, SITE, article), cfg)
        ),
        SITE
      ),
      `${SITE}/blog/${article.slug}.md`
    );
    const articleMd = buildArticleMarkdown(article, rawArticleHtml);
    articlesBySlug[article.slug] = {
      article,
      html: renderedArticleHtml,
      markdown: articleMd,
    };
    articlesMdOrdered.push({ slug: article.slug, markdown: articleMd });
  }

  // Также подхватываем html-файлы блога на диске, если статья есть на диске без записи в articles.json
  try {
    const diskHtmlFiles = fs.readdirSync(path.join(publicDir, 'blog'))
      .filter((f) => f.endsWith('.html') && f !== 'index.html');
    for (const f of diskHtmlFiles) {
      const slug = f.slice(0, -'.html'.length);
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || articlesBySlug[slug]) continue;
      const rawHtml = fs.readFileSync(path.join(publicDir, 'blog', f), 'utf8');
      const fallbackArticle: Article = {
        slug,
        title: slug,
        description: '',
        tags: [],
        date: '2026-01-01',
        readingMinutes: 5,
        ogImage: '/og/default.png',
      };
      const renderedHtml = injectMarkdownAlternateLink(
        ensureMainContentId(injectSiteConfig(injectArticleJsonLd(rawHtml, SITE, undefined), cfg)),
        `${SITE}/blog/${slug}.md`
      );
      articlesBySlug[slug] = {
        article: fallbackArticle,
        html: renderedHtml,
        markdown: buildArticleMarkdown(fallbackArticle, rawHtml),
      };
    }
  } catch {
    // ignore
  }

  const legalBySlug = {} as ScanflowPromoBundle['legalBySlug'];
  for (const slug of LEGAL_PAGES) {
    const rawLegal = fs.readFileSync(path.join(publicDir, 'legal', `${slug}.html`), 'utf8');
    const renderedLegal = injectMarkdownAlternateLink(
      ensureMainContentId(injectSiteConfig(renderLegalPage(rawLegal, operator), cfg)),
      `${SITE}/${slug}.md`
    );
    legalBySlug[slug] = {
      html: renderedLegal,
      markdown: buildLegalMarkdown(slug, renderedLegal),
    };
  }

  const sitemapXml = buildSitemapXml(SITE, articles);
  const rssXml = buildRssXml(SITE, articles);
  const llmsTxt = buildLlmsTxt(SITE, rawLanding, articles);
  const llmsFullTxt = buildLlmsFullTxt(llmsTxt, landingMarkdown, articlesMdOrdered);

  return {
    landingHtml,
    landingMarkdown,
    blogIndexHtml,
    blogIndexMarkdown,
    articlesBySlug,
    legalBySlug,
    sitemapXml,
    rssXml,
    llmsTxt,
    llmsFullTxt,
  };
}

export function readPromoEnvelopeSync(
  cacheDir?: string
): PromoSnapshotEnvelope<ScanflowPromoBundle> | null {
  const filePath = resolvePromoBundlePath(cacheDir);
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as PromoSnapshotEnvelope<ScanflowPromoBundle>;
    if (
      !parsed ||
      parsed.version !== 1 ||
      parsed.dataset !== DATASET_NAME ||
      !parsed.data
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

const PROMO_BUNDLE_MEMO_LIMIT = 8;
const PROMO_SIG_TTL_MS = 5_000;
interface PromoBundleMemoEntry {
  filePath: string;
  mtimeMs: number;
  size: number;
  sourceSignature: string;
  checkedAtMs: number;
  data: ScanflowPromoBundle;
}
const promoBundleMemo = new Map<string, PromoBundleMemoEntry>();

function setPromoBundleMemo(key: string, entry: PromoBundleMemoEntry): void {
  if (promoBundleMemo.size >= PROMO_BUNDLE_MEMO_LIMIT && !promoBundleMemo.has(key)) {
    const oldest = promoBundleMemo.keys().next().value;
    if (oldest !== undefined) promoBundleMemo.delete(oldest);
  }
  promoBundleMemo.delete(key);
  promoBundleMemo.set(key, entry);
}

export function writePromoBundleAtomicSync(
  data: ScanflowPromoBundle,
  sourceSignature: string,
  cacheDir?: string
): PromoSnapshotEnvelope<ScanflowPromoBundle> {
  const filePath = resolvePromoBundlePath(cacheDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  const envelope: PromoSnapshotEnvelope<ScanflowPromoBundle> = {
    version: 1,
    dataset: DATASET_NAME,
    generatedAt: new Date().toISOString(),
    sourceSignature,
    data,
  };
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(envelope, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
  promoBundleMemo.clear();
  return envelope;
}

function readOrBuildPromoBundleWithSig(
  publicDir: string = path.resolve(process.cwd(), 'public'),
  cacheDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): { data: ScanflowPromoBundle; sourceSignature: string } {
  const dir = cacheDir || resolvePromoCacheDir(env);
  const filePath = resolvePromoBundlePath(dir);
  const memoKey = `${dir}::${publicDir}`;
  const isDefaultEnv = env === process.env;
  const now = Date.now();
  const ttlMs = process.env.VITEST ? 0 : PROMO_SIG_TTL_MS;

  const cached = isDefaultEnv ? promoBundleMemo.get(memoKey) : undefined;
  if (cached && cached.filePath === filePath) {
    if (ttlMs > 0 && now - cached.checkedAtMs < ttlMs) {
      return { data: cached.data, sourceSignature: cached.sourceSignature };
    }
    try {
      const st = fs.statSync(filePath);
      if (st.mtimeMs === cached.mtimeMs && st.size === cached.size) {
        if (env.PROMO_CACHE_LOCKED === '1') {
          cached.checkedAtMs = now;
          return { data: cached.data, sourceSignature: cached.sourceSignature };
        }
        const currentSig = computePromoSourceSignature(publicDir, env);
        if (currentSig === cached.sourceSignature) {
          cached.checkedAtMs = now;
          return { data: cached.data, sourceSignature: cached.sourceSignature };
        }
      }
    } catch {
      // Bundle file removed/replaced — fall through to rebuild.
    }
  }

  const existing = readPromoEnvelopeSync(dir);
  const cacheEntry = (data: ScanflowPromoBundle, sig: string) => {
    if (!isDefaultEnv) return;
    try {
      const st = fs.statSync(filePath);
      setPromoBundleMemo(memoKey, {
        filePath,
        mtimeMs: st.mtimeMs,
        size: st.size,
        sourceSignature: sig,
        checkedAtMs: now,
        data,
      });
    } catch {
      // Read-only sandbox where bundle wasn't written to disk.
    }
  };

  if (existing && env.PROMO_CACHE_LOCKED === '1') {
    cacheEntry(existing.data, existing.sourceSignature);
    return { data: existing.data, sourceSignature: existing.sourceSignature };
  }
  const currentSig = computePromoSourceSignature(publicDir, env);
  if (existing && existing.sourceSignature === currentSig) {
    cacheEntry(existing.data, currentSig);
    return { data: existing.data, sourceSignature: currentSig };
  }
  const fresh = buildPromoBundleFromDiskSources(publicDir, env);
  try {
    writePromoBundleAtomicSync(fresh, currentSig, dir);
  } catch {
    // Если диск только для чтения в песочнице — безопасно отдаём свежую сборку
  }
  cacheEntry(fresh, currentSig);
  return { data: fresh, sourceSignature: currentSig };
}

/**
 * Читает прогретый JSON-снапшот промо-страниц с диска (0 обращений к БД).
 * Кэширует разобранный снапшот в памяти с коротким TTL/mtime-проверкой,
 * чтобы не блокировать event loop синхронным JSON.parse и statSync на каждом запросе.
 */
export function readOrBuildPromoBundle(
  publicDir: string = path.resolve(process.cwd(), 'public'),
  cacheDir?: string,
  env: NodeJS.ProcessEnv = process.env
): ScanflowPromoBundle {
  return readOrBuildPromoBundleWithSig(publicDir, cacheDir, env).data;
}

export function refreshPromoBundle(
  publicDir: string = path.resolve(process.cwd(), 'public'),
  cacheDir?: string,
  env: NodeJS.ProcessEnv = process.env
): PromoSnapshotEnvelope<ScanflowPromoBundle> {
  const sig = computePromoSourceSignature(publicDir, env);
  const fresh = buildPromoBundleFromDiskSources(publicDir, env);
  return writePromoBundleAtomicSync(fresh, sig, cacheDir);
}

export type LocalizedPageSpec =
  | { kind: 'landing' }
  | { kind: 'blogIndex' }
  | { kind: 'article'; slug: string }
  | { kind: 'legal'; slug: LegalPage };

const LOCALIZED_CACHE_LIMIT = 48;
const localizedPageCache = new Map<string, string>();

export function clearLocalizedPageCache(): void {
  localizedPageCache.clear();
  promoBundleMemo.clear();
}

function setLocalizedCache(key: string, value: string): void {
  if (localizedPageCache.size >= LOCALIZED_CACHE_LIMIT) {
    const oldest = localizedPageCache.keys().next().value;
    if (oldest !== undefined) localizedPageCache.delete(oldest);
  }
  localizedPageCache.set(key, value);
}

function resolvePageInputs(bundle: ScanflowPromoBundle, spec: LocalizedPageSpec): {
  html: string;
  markdown: string;
  scope: string;
  basePath: string;
} | null {
  if (spec.kind === 'landing') {
    return { html: bundle.landingHtml, markdown: bundle.landingMarkdown, scope: 'landing', basePath: '/' };
  }
  if (spec.kind === 'blogIndex') {
    return { html: bundle.blogIndexHtml, markdown: bundle.blogIndexMarkdown, scope: 'blogIndex', basePath: '/blog' };
  }
  if (spec.kind === 'article') {
    const entry = bundle.articlesBySlug[spec.slug];
    if (!entry) return null;
    return { html: entry.html, markdown: entry.markdown, scope: `blog.${spec.slug}`, basePath: `/blog/${spec.slug}` };
  }
  const legal = bundle.legalBySlug[spec.slug];
  if (!legal) return null;
  return { html: legal.html, markdown: legal.markdown, scope: `legal.${spec.slug}`, basePath: `/${spec.slug}` };
}

/**
 * Рендерит локализованную публичную HTML-страницу из прогретых снимков на диске (0 SQL).
 * Для `ru` применяются только безопасные переопределения `ru` (если есть) + hreflang и переключатель языков.
 */
export function renderLocalizedPublicPage(
  spec: LocalizedPageSpec,
  locale: Locale,
  publicDir: string = path.resolve(process.cwd(), 'public'),
  cacheDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): { html: string; canonicalUrl: string; basePath: string } | null {
  const dir = cacheDir || resolvePromoCacheDir(env);
  const { data: bundle, sourceSignature: sig } = readOrBuildPromoBundleWithSig(publicDir, dir, env);
  const resolved = resolvePageInputs(bundle, spec);
  if (!resolved) return null;

  const ovStamp = localeOverridesStamp(locale, dir);
  const hidStamp = hiddenLocalesStamp(dir);
  const cacheKey = `${dir}::${sig}::${spec.kind}::${'slug' in spec ? spec.slug : ''}::${locale}::${ovStamp}::${hidStamp}`;
  const canonicalUrl = `${SITE}${localizedHref(resolved.basePath, locale)}`;

  const hit = localizedPageCache.get(cacheKey);
  if (hit !== undefined) {
    localizedPageCache.delete(cacheKey);
    localizedPageCache.set(cacheKey, hit);
    return { html: hit, canonicalUrl, basePath: resolved.basePath };
  }

  const merged = getMergedCatalog(locale, { publicDir, cacheDir: dir });
  const hidden = readHiddenLocalesSnapshot(dir);
  const clientMessages = pickClientMessages(merged);

  const html = localizePublicHtml({
    html: resolved.html,
    scope: resolved.scope,
    locale,
    basePath: resolved.basePath,
    siteUrl: SITE,
    translations: merged,
    hiddenLocales: hidden,
    clientMessages,
  });
  setLocalizedCache(cacheKey, html);
  return { html, canonicalUrl, basePath: resolved.basePath };
}

/** Возвращает локализованную Markdown-версию публичной страницы (0 SQL). */
export function renderLocalizedPublicMarkdown(
  spec: LocalizedPageSpec,
  locale: Locale,
  publicDir: string = path.resolve(process.cwd(), 'public'),
  cacheDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): { markdown: string; canonicalUrl: string } | null {
  const dir = cacheDir || resolvePromoCacheDir(env);
  const bundle = readOrBuildPromoBundle(publicDir, dir, env);
  const resolved = resolvePageInputs(bundle, spec);
  if (!resolved) return null;

  const canonicalUrl = `${SITE}${localizedHref(resolved.basePath, locale)}`;
  if (locale === DEFAULT_LOCALE) {
    return { markdown: resolved.markdown, canonicalUrl };
  }
  const page = renderLocalizedPublicPage(spec, locale, publicDir, dir, env);
  if (!page) return null;
  const prose = htmlProseToMarkdown(page.html);
  const markdown = prose ? `${prose}\n\nCanonical URL: ${canonicalUrl}\n` : resolved.markdown;
  return { markdown, canonicalUrl };
}

/** Локализованная страница 404 (0 SQL). */
export function renderLocalized404(
  locale: Locale,
  publicDir: string = path.resolve(process.cwd(), 'public'),
  cacheDir?: string,
): string {
  const dir = cacheDir || resolvePromoCacheDir();
  let raw = '';
  try {
    raw = fs.readFileSync(path.join(publicDir, '404.html'), 'utf8');
  } catch {
    return '<!doctype html><html><body><h1>404</h1></body></html>';
  }
  const merged = getMergedCatalog(locale, { publicDir, cacheDir: dir });
  const hidden = readHiddenLocalesSnapshot(dir);
  const clientMessages = pickClientMessages(merged);
  return localizePublicHtml({
    html: raw,
    scope: 'error404',
    locale,
    basePath: '/',
    siteUrl: SITE,
    translations: merged,
    hiddenLocales: hidden,
    clientMessages,
  });
}

/** Локализованная RSS-лента блога `/:locale/blog/rss.xml` (0 SQL). */
export function renderLocalizedRss(
  locale: Locale,
  publicDir: string = path.resolve(process.cwd(), 'public'),
  cacheDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const dir = cacheDir || resolvePromoCacheDir(env);
  const bundle = readOrBuildPromoBundle(publicDir, dir, env);
  if (locale === DEFAULT_LOCALE) return bundle.rssXml;
  const articles = Object.values(bundle.articlesBySlug).map((e) => e.article);
  const merged = getMergedCatalog(locale, { publicDir, cacheDir: dir });
  return buildRssXml(SITE, articles, locale, merged);
}

/** Локализованный `/:locale/llms.txt` (0 SQL). */
export function renderLocalizedLlmsTxt(
  locale: Locale,
  publicDir: string = path.resolve(process.cwd(), 'public'),
  cacheDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const dir = cacheDir || resolvePromoCacheDir(env);
  const bundle = readOrBuildPromoBundle(publicDir, dir, env);
  if (locale === DEFAULT_LOCALE) return bundle.llmsTxt;
  const landing = renderLocalizedPublicPage({ kind: 'landing' }, locale, publicDir, dir, env);
  const articles = Object.values(bundle.articlesBySlug).map((e) => e.article);
  const merged = getMergedCatalog(locale, { publicDir, cacheDir: dir });
  return buildLocalizedLlmsTxt(SITE, landing?.html || bundle.landingHtml, articles, locale, merged);
}

/** Локализованный `/:locale/llms-full.txt` (0 SQL). */
export function renderLocalizedLlmsFullTxt(
  locale: Locale,
  publicDir: string = path.resolve(process.cwd(), 'public'),
  cacheDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const dir = cacheDir || resolvePromoCacheDir(env);
  const bundle = readOrBuildPromoBundle(publicDir, dir, env);
  if (locale === DEFAULT_LOCALE) return bundle.llmsFullTxt;
  const intro = renderLocalizedLlmsTxt(locale, publicDir, dir, env);
  const landingMd = renderLocalizedPublicMarkdown({ kind: 'landing' }, locale, publicDir, dir, env);
  return `${intro}\n---\n\n${landingMd?.markdown || ''}`;
}

/** Локализованная региональная страница СНГ `/solutions/:slug` и `/:locale/solutions/:slug` (0 SQL). */
export function renderLocalizedRegionalPage(
  slug: string,
  locale: Locale,
  publicDir: string = path.resolve(process.cwd(), 'public'),
  cacheDir?: string,
): { html: string; canonicalUrl: string } | null {
  const def = findRegionalPage(slug);
  if (!def) return null;
  const dir = cacheDir || resolvePromoCacheDir();
  const raw = buildRegionalPageHtml(def, SITE);
  const merged = getMergedCatalog(locale, { publicDir, cacheDir: dir });
  const hidden = readHiddenLocalesSnapshot(dir);
  const clientMessages = pickClientMessages(merged);
  const basePath = `/solutions/${def.slug}`;
  const html = localizePublicHtml({
    html: raw,
    scope: `regional.${def.slug}`,
    locale,
    basePath,
    siteUrl: SITE,
    translations: merged,
    hiddenLocales: hidden,
    clientMessages,
  });
  return { html, canonicalUrl: `${SITE}${localizedHref(basePath, locale)}` };
}

/** Печатная локализованная листовка A4 `/promo/scanflow-leaflet.:locale.html` (0 SQL). */
export function renderLocalizedLeafletHtml(
  locale: Locale,
  publicDir: string = path.resolve(process.cwd(), 'public'),
  cacheDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const dir = cacheDir || resolvePromoCacheDir(env);
  const landing = renderLocalizedPublicPage({ kind: 'landing' }, locale, publicDir, dir, env);
  const html = landing?.html || '';
  const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
  const title = titleMatch ? titleMatch[1] : 'ScanFlow';
  const desc = landingDescription(html);
  const faq = landingFaq(html).slice(0, 6);
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const faqItems = faq
    .map((f) => `<div class="faq"><h3>${esc(f.q)}</h3><p>${esc(f.a)}</p></div>`)
    .join('\n');
  const canonical = `${SITE}${localizedHref('/', locale)}`;
  return `<!DOCTYPE html>
<html lang="${locale}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${esc(title)} — Overview</title>
  <meta name="robots" content="noindex, follow">
  <style>
    @page { size: A4; margin: 16mm; }
    body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; color: #0f172a; max-width: 780px; margin: 0 auto; padding: 24px; line-height: 1.5; }
    .bar { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding-bottom: 14px; border-bottom: 2px solid #10b981; margin-bottom: 20px; }
    .brand { font-weight: 800; font-size: 22px; }
    .btn { background: #0f172a; color: #fff; border: 0; border-radius: 8px; padding: 8px 16px; cursor: pointer; font-weight: 600; }
    h1 { font-size: 26px; margin: 0 0 12px; }
    .desc { font-size: 16px; color: #334155; margin: 0 0 22px; }
    .faq { margin-bottom: 14px; padding: 12px 14px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; break-inside: avoid; }
    .faq h3 { margin: 0 0 6px; font-size: 15px; }
    .faq p { margin: 0; font-size: 14px; color: #475569; }
    .foot { margin-top: 24px; padding-top: 12px; border-top: 1px solid #cbd5e1; font-size: 13px; color: #64748b; }
    @media print { .no-print { display: none !important; } body { padding: 0; } }
  </style>
</head>
<body>
  <div class="bar">
    <span class="brand">ScanFlow</span>
    <button type="button" class="btn no-print" onclick="window.print()">Print / Save PDF</button>
  </div>
  <h1>${esc(title)}</h1>
  <p class="desc">${esc(desc)}</p>
  ${faqItems}
  <div class="foot">${esc(canonical)}</div>
</body>
</html>`;
}

/** Подготавливает данные для генерации локализованной OG-картинки (0 SQL). */
export function resolveOgCardInput(
  kind: 'landing' | 'blog' | 'regional',
  slug: string,
  locale: Locale,
  publicDir: string = path.resolve(process.cwd(), 'public'),
  cacheDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): OgCardInput | null {
  const dir = cacheDir || resolvePromoCacheDir(env);
  const bundle = readOrBuildPromoBundle(publicDir, dir, env);
  const merged = getMergedCatalog(locale, { publicDir, cacheDir: dir });

  if (kind === 'landing') {
    const landing = renderLocalizedPublicPage({ kind: 'landing' }, locale, publicDir, dir, env);
    const html = landing?.html || bundle.landingHtml;
    const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
    const title = titleMatch ? titleMatch[1].replace(/\s*[—–-]\s*ScanFlow.*$/i, '').trim() : 'ScanFlow';
    const subtitle = landingDescription(html) || 'OCR → 1C';
    return {
      locale,
      slug: 'landing',
      eyebrow: 'ScanFlow',
      title,
      subtitle,
      urlLabel: `scanflow.ru${localizedHref('/', locale)}`,
    };
  }

  if (kind === 'blog') {
    const entry = bundle.articlesBySlug[slug];
    if (!entry) return null;
    const scope = `blog.${slug}`;
    const cleanTitle = entry.article.title.replace(/\s+/g, ' ').trim();
    const cleanDesc = entry.article.description.replace(/\s+/g, ' ').trim();
    const keyHash = (s: string) => `${scope}.${crypto.createHash('sha256').update(s).digest('hex').slice(0, 10)}`;
    const title = merged[keyHash(cleanTitle)] || cleanTitle;
    const subtitle = merged[keyHash(cleanDesc)] || cleanDesc;
    return {
      locale,
      slug: `blog-${slug}`,
      eyebrow: 'ScanFlow Blog',
      title,
      subtitle,
      urlLabel: `scanflow.ru${localizedHref(`/blog/${slug}`, locale)}`,
    };
  }

  const regional = findRegionalPage(slug);
  if (!regional) return null;
  const scope = `regional.${regional.slug}`;
  const keyHash = (s: string) => `${scope}.${crypto.createHash('sha256').update(s).digest('hex').slice(0, 10)}`;
  return {
    locale,
    slug: `solutions-${regional.slug}`,
    eyebrow: merged[keyHash(regional.eyebrow)] || regional.eyebrow,
    title: merged[keyHash(regional.h1)] || regional.h1,
    subtitle: merged[keyHash(regional.metaDescription)] || regional.metaDescription,
    urlLabel: `scanflow.ru${localizedHref(`/solutions/${regional.slug}`, locale)}`,
  };
}
