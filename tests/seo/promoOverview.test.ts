import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import { billingPlans } from '../../src/billing/catalog';
import { renderPurpose } from '../../src/sber/purposeTemplate';
// Скрипты сборки ролика и листовки (tools/promo, docs/promo.md): чистые функции без браузера.
import { MARKS, between, fileUrl, minutesWords, renderOverview, renderVideoLd, videoJsonLd } from '../../tools/promo/landing.mjs';
import { landingPlans, plainText, softMasks } from '../../tools/promo/leaflet.mjs';
import { PURPOSE_TEMPLATE, STAR, purposeFor } from '../../tools/promo/data.mjs';

const ROOT = path.resolve(__dirname, '../..');
const PROMO = path.join(ROOT, 'public/promo');
const manifest = JSON.parse(fs.readFileSync(path.join(PROMO, 'overview.json'), 'utf8'));
const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const narration = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/promo/narration.json'), 'utf8'));

type Entry = { path: string; sha: string; bytes: number };
const entries = (files: Record<string, Entry>) => Object.entries(files);

describe('видеообзор и листовка на главной: файлы', () => {
  const all = [...entries(manifest.video.files), ...entries(manifest.leaflet.files)];

  it.each(all)('%s лежит в public/promo с хешем и размером из манифеста', (_key, f) => {
    const file = path.join(PROMO, f.path);
    expect(fs.existsSync(file)).toBe(true);
    const buf = fs.readFileSync(file);
    expect(buf.length).toBe(f.bytes);
    expect(createHash('sha256').update(buf).digest('hex').slice(0, 10)).toBe(f.sha);
  });

  it('в public/promo нет лишних файлов, которых нет в манифесте', () => {
    const listed = new Set(['overview.json', ...all.map(([, f]) => f.path)]);
    expect(fs.readdirSync(PROMO).filter((f) => !listed.has(f))).toEqual([]);
  });

  it('листовка — две страницы и без мягких масок (их iPhone рисует серыми плашками)', () => {
    const pdf = fs.readFileSync(path.join(PROMO, manifest.leaflet.files.pdf.path));
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(pdf.toString('latin1').match(/\/Type\s*\/Page(?!s)/g)?.length).toBe(2);
    expect(softMasks(pdf)).toBe(0);
    expect(manifest.leaflet.pages).toBe(2);
  });

  it('ролик не длиннее трёх минут, главы идут по порядку с нуля', () => {
    const { duration, chapters } = manifest.video;
    expect(duration).toBeGreaterThan(60);
    expect(duration).toBeLessThan(180);
    expect(chapters[0].start).toBe(0);
    chapters.slice(1).forEach((c: { start: number }, i: number) => expect(c.start).toBeGreaterThan(chapters[i].start));
    expect(chapters[chapters.length - 1].start).toBeLessThan(duration);
  });
});

describe('видеообзор: тексты', () => {
  const cues = fs.readFileSync(path.join(PROMO, manifest.video.files.captions.path), 'utf8')
    .trim().split(/\n\n+/).slice(1)
    .map((block) => {
      const [, time, ...text] = block.split('\n');
      const [start, end] = time.split(' --> ').map((t) => {
        const [h, m, s] = t.split(':');
        return Number(h) * 3600 + Number(m) * 60 + Number(s);
      });
      return { start, end, text: text.join('\n') };
    });

  it('субтитры — те же фразы, что в narration.json, по порядку, внутри ролика и без наложений', () => {
    expect(cues.map((c) => c.text)).toEqual(narration.lines.map((l: { text: string }) => l.text));
    cues.forEach((c, i) => {
      expect(c.end).toBeGreaterThan(c.start);
      if (i > 0) expect(c.start).toBeGreaterThan(cues[i - 1].end);
    });
    expect(cues[cues.length - 1].end).toBeLessThanOrEqual(manifest.video.duration);
  });

  it('главы — сцены narration.json, каждая фраза начинается в своей главе', () => {
    const { chapters } = manifest.video;
    expect(chapters.map((c: { id: string; title: string }) => [c.id, c.title]))
      .toEqual(narration.scenes.map((s: { id: string; title: string }) => [s.id, s.title]));
    narration.lines.forEach((l: { scene: string }, i: number) => {
      const at = chapters.findIndex((c: { id: string }) => c.id === l.scene);
      expect(cues[i].start).toBeGreaterThanOrEqual(chapters[at].start);
      if (chapters[at + 1]) expect(cues[i].start).toBeLessThan(chapters[at + 1].start);
    });
  });

  it('назначение платежа в ролике — как его соберёт настоящий шаблон по умолчанию', () => {
    const migrations = fs.readFileSync(path.join(ROOT, 'src/database/migrations.ts'), 'utf8');
    expect(migrations).toContain(`DEFAULT '${PURPOSE_TEMPLATE}'`);
    expect(purposeFor(STAR)).toBe(renderPurpose(PURPOSE_TEMPLATE, {
      invoice_number: STAR.number,
      invoice_date: STAR.date,
      total_sum: STAR.total,
      vat_sum: STAR.vat,
      vat_rate: STAR.items[0].vat_rate,
      supplier: STAR.supplier.name,
    }));
  });
});

describe('видеообзор: разметка главной', () => {
  it('блок и JSON-LD на странице совпадают со сборкой tools/promo/landing.mjs', () => {
    expect(between(indexHtml, MARKS.overview)).toBe(renderOverview(manifest));
    expect(between(indexHtml, MARKS.ld)).toBe(renderVideoLd(manifest));
  });

  it('файлы на странице — с хешем содержимого, чтобы новый ролик доходил сразу', () => {
    for (const [, f] of [...entries(manifest.video.files), ...entries(manifest.leaflet.files)]) {
      expect(indexHtml).toContain(fileUrl(f));
    }
  });

  it('JSON-LD — VideoObject с главами, которые ведут на свою секунду ролика', () => {
    const ld = videoJsonLd(manifest);
    expect(ld['@type']).toBe('VideoObject');
    expect(ld.duration).toMatch(/^PT\d+M\d+S$/);
    expect(ld.hasPart).toHaveLength(manifest.video.chapters.length);
    ld.hasPart.forEach((clip: { startOffset: number; endOffset: number; url: string }) => {
      expect(clip.endOffset).toBeGreaterThan(clip.startOffset);
      expect(clip.url).toBe(`https://scanflow.ru/?t=${clip.startOffset}#overview`);
    });
    const json = between(indexHtml, MARKS.ld).replace(/^\s*<script type="application\/ld\+json">/, '').replace(/<\/script>\s*$/, '');
    expect(JSON.parse(json)).toEqual(ld);
  });

  it('пункт меню и ссылка в подвале ведут на блок', () => {
    expect(indexHtml).toContain('<a href="#overview">Обзор</a>');
    expect(indexHtml).toContain('<a href="#overview">Видеообзор</a>');
    expect(indexHtml).toContain('id="overview"');
  });

  it('заголовок называет длительность словами', () => {
    expect(minutesWords(122.9)).toBe('две минуты');
    expect(minutesWords(61)).toBe('одну минуту');
    expect(minutesWords(400)).toBe('7 минут');
  });
});

describe('листовка: тексты сходятся с главной и биллингом', () => {
  const { plans, enterprise } = landingPlans(indexHtml);
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  let leaflet = '';
  let title = '';

  beforeAll(async () => {
    // Текст самого PDF: цены и пункты тарифов вшиты в файл при сборке — правка главной без
    // пересборки листовки (node tools/promo/leaflet.mjs) должна ронять этот тест.
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const data = new Uint8Array(fs.readFileSync(path.join(PROMO, manifest.leaflet.files.pdf.path)));
    const doc = await pdfjs.getDocument({ data, isEvalSupported: false, verbosity: 0 }).promise;
    const pages: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const { items } = await (await doc.getPage(i)).getTextContent();
      pages.push(items.map((it: { str?: string; hasEOL?: boolean }) => (it.str ?? '') + (it.hasEOL ? ' ' : '')).join(''));
    }
    leaflet = norm(pages.join(' '));
    title = String(((await doc.getMetadata()).info as { Title?: string }).Title ?? '');
    await doc.destroy();
  }, 30_000);

  it('тарифы на главной — те же, что в src/billing/catalog.ts: названия, цены, страницы', () => {
    expect(plans.map((p: { name: string }) => p.name)).toEqual(billingPlans.map((p) => p.name));
    billingPlans.forEach((bp, i) => {
      expect(plans[i].price.replace(/\D/g, '')).toBe(String(bp.monthlyPriceKopecks / 100));
      const pagesLine = plans[i].items.map((it: { html: string }) => plainText(it.html)).find((t: string) => /страниц/.test(t));
      expect(pagesLine?.replace(/\D/g, '')).toBe(String(bp.pagesPerMonth));
    });
  });

  it('в PDF — тарифы с главной как есть: цена, срок и каждый пункт', () => {
    for (const p of plans) {
      const want = [p.name, `${p.price} ${p.unit}`, plainText(p.period), ...p.items.map((it: { html: string }) => plainText(it.html))];
      if (p.flag) want.push(plainText(p.flag));
      for (const w of want) expect(leaflet, `тариф «${p.name}»`).toContain(norm(w));
    }
    for (const w of [enterprise.name, plainText(enterprise.price), plainText(enterprise.text)]) {
      expect(leaflet, 'Enterprise').toContain(norm(w));
    }
  });

  it('в PDF — адрес почты с главной, оговорка про ИИ за рубежом и про вымышленные данные', () => {
    const email = indexHtml.match(/"email":\s*"([^"]+)"/)?.[1];
    expect(email).toBeTruthy();
    expect(leaflet).toContain(email);
    expect(norm(plainText(indexHtml))).toContain('храним в России, читает ИИ за рубежом');
    expect(leaflet).toContain('храним в России, читает ИИ за рубежом');
    expect(leaflet).toContain('Компания, поставщики и накладные на снимках вымышлены.');
    expect(title).toBe('ScanFlow — распознавание накладных для 1С:УНФ');
  });
});
