#!/usr/bin/env node
// Снимки кабинета и приложения /m/ для видеообзора и листовки (docs/promo.md).
//   node tools/promo/seed.mjs && node tools/promo/capture.mjs
// Компания «Кафе Липа» на дев-стенде (данные вымышленные). Кабинет 1440×900, телефон 390×844,
// оба при 2× — в кадре видео экран приближается, текст должен оставаться чётким.
// Для каждого снимка — рамки элементов (boxes.json): по ним видео ставит подсветку и наезд.
// Действия в кабинете настоящие (сверка, «Отправить в 1С»); в конце компания пересоздаётся.

import fs from 'node:fs';
import path from 'node:path';
import { OUT, STAND, STAND_DB, launchChromium, mkdirp, sh, writeJson } from './lib.mjs';
import { COMPANY, STAR, STORY, onecNumber } from './data.mjs';

const SHOTS = mkdirp(path.join(OUT, 'shots'));
const LAPTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

// Служебное стенда, которого нет у клиента с подключённым ИИ: точка «ИИ не подключён» у «Настроек».
const STAND_CSS = `
  #app-primary-nav a.nav-alert::after { display: none !important; }
  #notifications { display: none !important; }
  *, *::before, *::after { caret-color: transparent !important; }
`;

function sql(text) {
  return sh('mariadb', ['--protocol=socket', '--default-character-set=utf8mb4', '-uroot', '-N', STAND_DB], { input: text }).trim();
}

const starId = () => Number(sql(`SELECT i.id FROM invoices i JOIN users u ON u.id = i.owner_user_id
  WHERE u.username = '${COMPANY.username}' AND i.invoice_number = '${STAR.number}' LIMIT 1`));
const invId = (num) => Number(sql(`SELECT i.id FROM invoices i JOIN users u ON u.id = i.owner_user_id
  WHERE u.username = '${COMPANY.username}' AND i.invoice_number = '${num}' LIMIT 1`));

/** Рамки элементов: spec = селектор | { sel, text, nth, in: { sel, text } }. */
async function measure(page, marks) {
  return page.evaluate((marks) => {
    const pick = (spec, root = document) => {
      const s = typeof spec === 'string' ? { sel: spec } : spec;
      let scope = root;
      if (s.in) { scope = pick(s.in, root); if (!scope) return null; }
      let els = [...scope.querySelectorAll(s.sel)].filter((e) => e.getClientRects().length);
      if (s.text) els = els.filter((e) => e.textContent.replace(/\s+/g, ' ').includes(s.text));
      return els[s.nth || 0] || null;
    };
    const out = {};
    for (const [name, spec] of Object.entries(marks)) {
      const el = pick(spec);
      if (!el) { out[name] = null; continue; }
      const r = el.getBoundingClientRect();
      out[name] = { x: Math.round(r.left * 10) / 10, y: Math.round(r.top * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 };
    }
    return out;
  }, marks);
}

async function main() {
  // Чистое состояние компании (сверка и отправка ниже его меняют).
  sh('node', [path.join(path.dirname(new URL(import.meta.url).pathname), 'seed.mjs')], { stdio: 'inherit' });
  const id = starId();
  if (!id) throw new Error('Накладная № 2841 не найдена — сначала node tools/promo/seed.mjs');
  const mismatchId = invId('0563');

  const browser = await launchChromium();
  const boxes = {};
  const problems = [];

  async function open(device, url, colorScheme = 'light') {
    const phone = device === 'phone';
    const ctx = await browser.newContext({
      viewport: phone ? PHONE : LAPTOP, deviceScaleFactor: 2, colorScheme,
      isMobile: phone, hasTouch: phone, locale: 'ru-RU', timezoneId: 'Europe/Moscow',
    });
    await ctx.addInitScript(({ key, user }) => {
      try {
        localStorage.setItem('sf-onboarding-done', '1');
        localStorage.setItem('apiKey', key);
        localStorage.setItem('adminUsername', user);
        localStorage.setItem('adminRole', 'user');
        localStorage.setItem('sf-install-later', String(Date.now() + 864e5 * 30));
      } catch { /* нет хранилища */ }
    }, { key: COMPANY.apiKey, user: COMPANY.username });
    const page = await ctx.newPage();
    page.on('dialog', (d) => d.accept());
    page.on('console', (m) => { if (m.type() === 'error') problems.push(`${url}: ${m.text()}`); });
    page.on('pageerror', (e) => problems.push(`${url}: ${e.message}`));
    await page.goto(STAND + url, { waitUntil: 'networkidle' });
    await page.addStyleTag({ content: STAND_CSS });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(900);
    return { ctx, page };
  }

  async function snap(name, page, device, marks) {
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
    const m = await measure(page, marks);
    for (const [k, v] of Object.entries(m)) if (!v) problems.push(`${name}: нет элемента «${k}»`);
    boxes[name] = { device, ...(device === 'phone' ? PHONE : LAPTOP), marks: m };
    console.log(`снимок ${name}`);
  }

  const row = (num) => ({ sel: 'tr.clickable', text: num });
  const item = (n, sel) => ({ sel, in: { sel: 'tr[data-item-id]', nth: n - 1 } });

  try {
    // ── Телефон: главная, «Фото принято», накладная готова ──
    let { ctx, page } = await open('phone', '/m/');
    await snap('m-home', page, 'phone', { camera: '#m-camera-btn', tiles: '.m-tiles', recent: '.m-card' });
    await page.evaluate(() => window.Mobile.showAccepted('Фото принято', true));
    await page.waitForTimeout(700);
    await snap('m-accepted', page, 'phone', { title: '#m-shot-title', more: '#m-shot-more' });
    await ctx.close();

    ({ ctx, page } = await open('phone', `/m/#/inv/${id}`));
    await page.waitForTimeout(800);
    await snap('m-ready', page, 'phone', { status: '.m-status', send: { sel: 'button', text: 'Отправить в 1С' } });
    await ctx.close();

    // ── Кабинет: список ──
    ({ ctx, page } = await open('laptop', '/app.html#/invoices'));
    await snap('list', page, 'laptop', {
      table: '.invoices-table, table', row2841: row(STAR.number), row0563: row('0563'),
      onec2841: { sel: 'td[data-label="1С"]', in: row(STAR.number) },
      send2841: { sel: 'button', text: 'В 1С', in: row(STAR.number) },
      onec0563: { sel: 'td[data-label="1С"]', in: row('0563') },
      pay1093: { sel: 'td[data-label="Оплата"]', in: row('1093') },
      pay239: { sel: 'td[data-label="Оплата"]', in: row('239') },
      pay2817: { sel: 'td[data-label="Оплата"]', in: row('2817') },
      upload: { sel: 'a, button', text: 'Загрузить накладную' },
    });
    await ctx.close();

    // ── Карточка: товары и сопоставление ──
    ({ ctx, page } = await open('laptop', `/app.html#/invoices/${id}`));
    await page.waitForSelector('tr[data-item-id]');
    const itemMarks = {};
    for (const n of [1, 2, 3, 4, 5, 6]) {
      Object.assign(itemMarks, {
        [`name${n}`]: item(n, '.ic-row-name'), [`onec${n}`]: item(n, '.nom-picker-current'),
        [`qty${n}`]: item(n, '.ic-qty'), [`price${n}`]: item(n, '.item-edit-price'), [`total${n}`]: item(n, '.item-edit-total'),
      });
    }
    await snap('card', page, 'laptop', {
      head: '.ic-head', steps: '#ic-steps', stepVerify: '.ic-step[data-step="verify"]', stepOnec: '.ic-step[data-step="onec"]',
      stepPay: '.ic-step[data-step="pay"]', reqs: '.ic-reqs', scanBtn: { sel: '#invoice-decision button', text: 'скан' },
      reqNumber: '.ic-req--number', reqDate: '.ic-req--date', reqSupplier: '.ic-req--supplier', reqTotal: '.ic-req--total',
      tabs: '.ic-tabs, [role="tablist"]', ...itemMarks,
    });

    // ── Сверка со сканом: реквизит → скан на нём → «Совпадает» ──
    await page.click('.ic-req--number');
    await page.waitForSelector('#review-verify-ok', { state: 'visible' });
    await page.waitForTimeout(900);
    const reviewMarks = {
      region: '.review-region.active', confirm: '#review-confirm-bar', ok: '#review-verify-ok',
      workspace: '#invoice-source-workspace', reqs: '.ic-reqs', steps: '#ic-steps',
      reqNumber: '.ic-req--number', reqDate: '.ic-req--date', reqSupplier: '.ic-req--supplier',
    };
    await snap('review-1', page, 'laptop', reviewMarks);
    await page.click('#review-verify-ok');
    await page.waitForTimeout(1400);
    await snap('review-2', page, 'laptop', reviewMarks);
    for (let i = 0; i < 8; i++) {
      const ok = await page.$('#review-verify-ok');
      if (!ok || !(await ok.isVisible())) break;
      await ok.click();
      await page.waitForTimeout(900);
    }
    await page.waitForTimeout(800);
    await snap('review-done', page, 'laptop', { reqs: '.ic-reqs', steps: '#ic-steps', stepVerify: '.ic-step[data-step="verify"]',
      head: '#invoice-decision', workspace: '#invoice-source-workspace' });
    await ctx.close();

    // ── Отправка в 1С: кнопка шага → «В очереди» ──
    ({ ctx, page } = await open('laptop', `/app.html#/invoices/${id}`));
    await page.waitForSelector('#ic-steps .ic-step');
    await snap('ready', page, 'laptop', { steps: '#ic-steps', stepVerify: '.ic-step[data-step="verify"]',
      stepOnec: '.ic-step[data-step="onec"]', panel: '#ic-onec-panel', send: { sel: '#ic-onec-panel button', text: 'Отправить в 1С' },
      stepPay: '.ic-step[data-step="pay"]' });
    await page.locator('#ic-onec-panel button', { hasText: 'Отправить в 1С' }).click();
    await page.waitForTimeout(1800);
    await snap('queued', page, 'laptop', { steps: '#ic-steps', stepOnec: '.ic-step[data-step="onec"]', panel: '#ic-onec-panel' });
    await ctx.close();

    // ── 1С забрала и создала приходную (обработка 1С на стенде не стоит — состояние ставим в базе) ──
    // Время — как в истории ролика (21.10.2026), а не «сейчас» стенда.
    sql(`UPDATE invoices SET status = 'sent_to_1c', approved_at = '${STORY.approved}', onec_pulled_at = '${STORY.pulled}',
      sent_at = '${STORY.sent}', onec_status = 'posted', onec_document_ref = 'Приходная накладная ${onecNumber(STAR)}',
      onec_updated_at = '${STORY.sent}' WHERE id = ${id}`);
    ({ ctx, page } = await open('laptop', `/app.html#/invoices/${id}`));
    await page.waitForSelector('#ic-steps .ic-step');
    await snap('sent', page, 'laptop', { steps: '#ic-steps', stepOnec: '.ic-step[data-step="onec"]', stepPay: '.ic-step[data-step="pay"]', head: '.ic-head' });
    await ctx.close();

    ({ ctx, page } = await open('laptop', '/app.html#/invoices'));
    await snap('list-sent', page, 'laptop', {
      row2841: row(STAR.number), onec2841: { sel: 'td[data-label="1С"]', in: row(STAR.number) },
      pay2841: { sel: 'td[data-label="Оплата"]', in: row(STAR.number) },
      pay1093: { sel: 'td[data-label="Оплата"]', in: row('1093') }, pay239: { sel: 'td[data-label="Оплата"]', in: row('239') },
      pay2817: { sel: 'td[data-label="Оплата"]', in: row('2817') }, pay0551: { sel: 'td[data-label="Оплата"]', in: row('0551') },
    });
    await ctx.close();

    // ── Накладная с расхождением суммы ──
    ({ ctx, page } = await open('laptop', `/app.html#/invoices/${mismatchId}`));
    await page.waitForSelector('.ic-issues');
    await snap('mismatch', page, 'laptop', { issues: '.ic-issues', reqTotal: '.ic-req--total', steps: '#ic-steps', head: '.ic-head', reqs: '.ic-reqs' });
    await ctx.close();
  } finally {
    await browser.close();
    writeJson(path.join(SHOTS, 'boxes.json'), boxes);
    sh('node', [path.join(path.dirname(new URL(import.meta.url).pathname), 'seed.mjs')], { stdio: 'inherit' });
  }

  const unique = [...new Set(problems)];
  if (unique.length) {
    console.log(`\nЗамечания (${unique.length}):\n  ${unique.join('\n  ')}`);
  }
  console.log(`Снимки: ${path.relative(process.cwd(), SHOTS)} (${fs.readdirSync(SHOTS).filter((f) => f.endsWith('.png')).length})`);
}

main().catch((e) => { console.error(e); process.exit(1); });
