import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import { LANGUAGES, LOCALE_NAMES, type Locale } from '../i18n/locales';
import { resolvePromoCacheDir } from './promoCache';

/**
 * Генератор локализованных OG-картинок (1200×630 PNG) на сервере через SVG → Sharp.
 * Кэшируется на диске в `data/promo-cache/og/` с хэшем от текстов (0 SQL, мгновенная отдача).
 */

export interface OgCardInput {
  locale: Locale;
  slug: string;
  eyebrow: string;
  title: string;
  subtitle: string;
  urlLabel: string;
}

function escXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function wrapLines(text: string, maxChars: number, maxLines: number): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let cur = '';
  for (let idx = 0; idx < words.length; idx++) {
    const word = words[idx];
    const candidate = cur ? `${cur} ${word}` : word;
    if (candidate.length <= maxChars) {
      cur = candidate;
    } else {
      if (cur) lines.push(cur);
      if (lines.length === maxLines - 1) {
        // Собираем остаток на последней строке с усечением (по текущему индексу, не indexOf)
        const tail = words.slice(idx).join(' ');
        cur = tail.length > maxChars ? `${tail.slice(0, maxChars - 1).trim()}…` : tail;
        break;
      }
      cur = word.length > maxChars ? `${word.slice(0, maxChars - 1)}…` : word;
    }
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  return lines;
}

export function buildOgSvg(input: OgCardInput): string {
  const titleLines = wrapLines(input.title, 28, 3);
  const subtitleLines = wrapLines(input.subtitle, 54, 2);
  const langLabel = `${LOCALE_NAMES[input.locale]} · ${input.locale.toUpperCase()}`;
  const titleStartY = titleLines.length <= 2 ? 275 : 245;
  const titleLineHeight = 68;
  const subtitleStartY = titleStartY + titleLines.length * titleLineHeight + 28;

  const titleSvg = titleLines
    .map(
      (line, idx) =>
        `<text x="84" y="${titleStartY + idx * titleLineHeight}" fill="#F8FAFC" font-size="54" font-weight="700" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif">${escXml(line)}</text>`,
    )
    .join('\n  ');

  const subSvg = subtitleLines
    .map(
      (line, idx) =>
        `<text x="84" y="${subtitleStartY + idx * 38}" fill="#CBD5E1" font-size="27" font-weight="400" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif">${escXml(line)}</text>`,
    )
    .join('\n  ');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0B1220"/>
      <stop offset="55%" stop-color="#111C33"/>
      <stop offset="100%" stop-color="#0D2824"/>
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#10B981"/>
      <stop offset="100%" stop-color="#34D399"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="630" fill="url(#bg)"/>
  <circle cx="1060" cy="110" r="240" fill="#10B981" opacity="0.11"/>
  <circle cx="1120" cy="540" r="190" fill="#38BDF8" opacity="0.09"/>
  <rect x="84" y="64" width="6" height="44" rx="3" fill="url(#accent)"/>
  <text x="106" y="96" fill="#FFFFFF" font-size="30" font-weight="700" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif">ScanFlow</text>
  <rect x="860" y="64" width="256" height="44" rx="22" fill="#1E293B" stroke="#334155" stroke-width="1.5"/>
  <text x="988" y="93" text-anchor="middle" fill="#A7F3D0" font-size="20" font-weight="600" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif">${escXml(langLabel)}</text>
  <text x="84" y="176" fill="#34D399" font-size="22" font-weight="600" letter-spacing="1.2" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif">${escXml(input.eyebrow.toUpperCase())}</text>
  ${titleSvg}
  ${subSvg}
  <line x1="84" y1="536" x2="1116" y2="536" stroke="#334155" stroke-width="1.5"/>
  <text x="84" y="578" fill="#94A3B8" font-size="22" font-weight="500" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif">${escXml(input.urlLabel)}</text>
  <text x="1116" y="578" text-anchor="end" fill="#6EE7B7" font-size="22" font-weight="600" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif">OCR → 1C · ${escXml(LANGUAGES[input.locale].currency)}</text>
</svg>`;
}

export async function renderOgPng(
  input: OgCardInput,
  cacheDir?: string,
): Promise<Buffer> {
  const dir = path.join(cacheDir || resolvePromoCacheDir(), 'og');
  const safeSlug = input.slug.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'landing';
  const digest = crypto
    .createHash('sha256')
    .update(JSON.stringify(input))
    .digest('hex')
    .slice(0, 12);
  const filePath = path.join(dir, `${input.locale}-${safeSlug}-${digest}.png`);

  try {
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath);
    }
  } catch {
    // Перегенерируем
  }

  const svg = buildOgSvg(input);
  const buf = await sharp(Buffer.from(svg, 'utf8')).png({ compressionLevel: 8 }).toBuffer();

  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, filePath);
  } catch {
    // Кэширование best-effort
  }

  return buf;
}
