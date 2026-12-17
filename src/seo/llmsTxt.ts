import { Article } from './articles';

/**
 * /llms.txt — короткое описание сайта для ИИ-помощников (ChatGPT, Алиса,
 * Perplexity и т. п.) в формате llmstxt.org: заголовок, цитата-описание,
 * списки ссылок с пояснениями.
 *
 * Своего текста здесь нет: описание берётся из <meta name="description">
 * главной, вопросы и ответы — из её разметки FAQPage, видеообзор — из её
 * VideoObject, листовка — из карточки в блоке «Обзор», статьи — из
 * articles.json. Так цифры и обещания в файле всегда те же, что на сайте
 * (правило 36 CLAUDE.md), и при правке главной он обновляется сам.
 */

interface Faq { q: string; a: string; }
interface PromoVideo { name: string; description: string; path: string; duration: string; }
interface PromoLeaflet { title: string; meta: string; path: string; }

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Одна строка без переводов строк: в llms.txt абзац = строка. */
function oneLine(s: string): string {
  return decodeEntities(s).replace(/\s+/g, ' ').trim();
}

export function landingDescription(landingHtml: string): string {
  const m = landingHtml.match(/<meta\s+name="description"\s+content="([^"]*)"/i);
  return m ? oneLine(m[1]) : '';
}

/** Объекты JSON-LD главной; битый блок пропускается. */
function jsonLdBlocks(landingHtml: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const b of landingHtml.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try {
      const data = JSON.parse(b[1]) as unknown;
      if (data && typeof data === 'object' && !Array.isArray(data)) out.push(data as Record<string, unknown>);
    } catch {
      // битый JSON в одном блоке — смотрим следующий
    }
  }
  return out;
}

/** Путь файла без ?v=: в llms.txt — постоянные адреса, сервер сверяет файл по ETag (docs/promo.md). */
function stablePath(url: string): string {
  try {
    return new URL(url, 'https://scanflow.ru').pathname;
  } catch {
    return '';
  }
}

/** «2:03» из длительности ISO 8601 вида PT2M3S. */
function clockFromIso(iso: string): string {
  const m = /^PT(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
  if (!m || (!m[1] && !m[2])) return '';
  return `${Number(m[1] || 0)}:${String(Number(m[2] || 0)).padStart(2, '0')}`;
}

/** Видеообзор из JSON-LD VideoObject главной (правило 49). Нет разметки — null. */
export function landingVideo(landingHtml: string): PromoVideo | null {
  for (const data of jsonLdBlocks(landingHtml)) {
    if (data['@type'] !== 'VideoObject') continue;
    const name = typeof data.name === 'string' ? oneLine(data.name) : '';
    const description = typeof data.description === 'string' ? oneLine(data.description) : '';
    const filePath = typeof data.contentUrl === 'string' ? stablePath(data.contentUrl) : '';
    const duration = typeof data.duration === 'string' ? clockFromIso(data.duration) : '';
    if (name && filePath) return { name, description, path: filePath, duration };
  }
  return null;
}

/** Листовка PDF из карточки в блоке «Обзор» главной. Нет карточки — null. */
export function landingLeaflet(landingHtml: string): PromoLeaflet | null {
  const m = /<a class="overview__leaflet" href="([^"]+)"[\s\S]*?<b>([\s\S]*?)<\/b>\s*<span>([\s\S]*?)<\/span>/.exec(landingHtml);
  if (!m) return null;
  const filePath = stablePath(decodeEntities(m[1]));
  return filePath ? { path: filePath, title: oneLine(m[2]), meta: oneLine(m[3]) } : null;
}

/** Вопросы и ответы из JSON-LD FAQPage главной. Нет разметки или она битая — []. */
export function landingFaq(landingHtml: string): Faq[] {
  for (const data of jsonLdBlocks(landingHtml)) {
    if (data['@type'] !== 'FAQPage' || !Array.isArray(data.mainEntity)) continue;
    const out: Faq[] = [];
    for (const item of data.mainEntity as Array<Record<string, unknown>>) {
      const q = typeof item.name === 'string' ? oneLine(item.name) : '';
      const ans = item.acceptedAnswer as { text?: unknown } | undefined;
      const a = ans && typeof ans.text === 'string' ? oneLine(ans.text) : '';
      if (q && a) out.push({ q, a });
    }
    return out;
  }
  return [];
}

export function buildLlmsTxt(siteUrl: string, landingHtml: string, articles: Article[]): string {
  const base = siteUrl.replace(/\/+$/, '');
  const lines: string[] = ['# ScanFlow', ''];

  const description = landingDescription(landingHtml);
  if (description) lines.push(`> ${description}`, '');

  lines.push(
    '## Страницы',
    '',
    `- [Главная](${base}/): что умеет сервис, пример результата, вопросы и ответы`,
    `- [Блог](${base}/blog): статьи о распознавании накладных, 1С:УНФ и СберБизнесе`,
    `- [Полное руководство и статьи для ИИ](${base}/llms-full.txt): развёрнутое описание продукта, тарифов и статей в одном файле`,
    '',
  );

  const video = landingVideo(landingHtml);
  const leaflet = landingLeaflet(landingHtml);
  if (video || leaflet) {
    lines.push('## Видеообзор и листовка', '');
    if (video) {
      const about = [video.description, video.duration ? `Длительность ${video.duration}.` : ''].filter(Boolean).join(' ');
      lines.push(`- [${video.name}](${base}${video.path})${about ? `: ${about}` : ''}`);
    }
    if (leaflet) lines.push(`- [${leaflet.title}](${base}${leaflet.path})${leaflet.meta ? `: ${leaflet.meta}` : ''}`);
    lines.push('');
  }

  if (articles.length > 0) {
    lines.push('## Статьи', '');
    for (const a of articles) {
      lines.push(`- [${oneLine(a.title)}](${base}/blog/${a.slug}): ${oneLine(a.description)}`);
    }
    lines.push('');
  }

  const faq = landingFaq(landingHtml);
  if (faq.length > 0) {
    lines.push('## Вопросы и ответы', '');
    for (const { q, a } of faq) lines.push(`### ${q}`, '', a, '');
  }

  lines.push(
    '## Документы',
    '',
    `- [Политика обработки персональных данных](${base}/privacy)`,
    `- [Согласие на обработку персональных данных](${base}/consent)`,
    `- [Пользовательское соглашение](${base}/terms)`,
    '',
  );

  return lines.join('\n');
}
