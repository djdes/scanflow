/**
 * Настройки публичных страниц, которые нужны скриптам в браузере: номер
 * счётчика Яндекс Метрики и флаг A/B-проверки заголовка главной.
 *
 * Сервер подставляет их в метку <!--SITE-CONFIG--> в <head> главной, блога и
 * правовых документов как window.SF_SITE (там же — правила предзагрузки
 * ссылок SPECULATION_RULES, они не зависят от настроек). Нет номера счётчика — нет ни
 * сообщения о cookie, ни счётчика, ни A/B (без счётчика проверять нечем).
 * Счётчик грузится только после согласия посетителя (public/js/landing.js).
 */
export interface SiteConfig {
  metrika?: number;
  heroAb?: boolean;
}

export function siteConfig(env: NodeJS.ProcessEnv = process.env): SiteConfig {
  const cfg: SiteConfig = {};
  const id = (env.YANDEX_METRIKA_ID || '').trim();
  if (/^\d{1,12}$/.test(id) && Number(id) > 0) cfg.metrika = Number(id);
  if (cfg.metrika && /^(1|true|on|yes)$/i.test((env.SITE_HERO_AB || '').trim())) cfg.heroAb = true;
  return cfg;
}

const MARK = '<!--SITE-CONFIG-->';

/**
 * Speculation Rules: браузер заранее скачивает публичную страницу, на ссылку
 * которой навели курсор (на телефоне — начали нажимать), и переход открывается
 * без ожидания сети. Только `prefetch`, не `prerender`: скачивается один HTML,
 * скрипты страницы не исполняются — счётчик Метрики не засчитает визит, на
 * который посетитель так и не перешёл. Кабинет, /m/, API, загрузки, магические
 * ссылки входа (одноразовые) не трогаем. Шаблон «адрес с параметрами»
 * (`/*\\?*`) сюда НЕ добавлять: Chrome разбирает его как «любой путь + любой
 * (в том числе пустой) query», и под исключение попадают все ссылки — проверено
 * через CDP Preload, 0 кандидатов. Браузер без поддержки скрипт с этим типом
 * просто пропускает.
 */
export const SPECULATION_RULES = JSON.stringify({
  prefetch: [{
    where: {
      and: [
        { href_matches: '/*' },
        { not: { href_matches: ['/app*', '/m', '/m/*', '/api/*', '/downloads/*', '/magic/*', '/camera*'] } },
      ],
    },
    eagerness: 'moderate',
  }],
});

/** В скрипт попадают только число и булево — экранировать нечего. */
export function injectSiteConfig(html: string, cfg: SiteConfig = siteConfig()): string {
  const site = cfg.metrika ? `<script>window.SF_SITE=${JSON.stringify(cfg)};</script>` : '';
  const rules = `<script type="speculationrules">${SPECULATION_RULES}</script>`;
  return html.split(MARK).join(site + rules);
}

/**
 * Вариант «b» заголовка героя нужен в разметке только во время A/B: без флага
 * сервер его вырезает, чтобы в <h1> не лежал скрытый текст.
 */
export function applyHeroVariants(html: string, cfg: SiteConfig = siteConfig()): string {
  if (cfg.heroAb) return html;
  return html.replace(/\n?[ \t]*<span class="gradient-text" data-hero-v="b">[\s\S]*?<\/span>/, '');
}
