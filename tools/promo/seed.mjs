#!/usr/bin/env node
// Вымышленная компания «Кафе Липа» на дев-стенде — для съёмки видеообзора и листовки.
//   bash .claude/skills/dev-stand/stand.sh      # сначала поднять стенд
//   node tools/promo/seed.mjs                   # затем компания, накладные и «сканы»
// Повторный запуск стирает данные только этой компании и вставляет заново.
// Только база *_dev на этой машине (стенд), никогда не прод: данные выдуманы (правило 36).

import fs from 'node:fs';
import path from 'node:path';
import { ROOT, HERE, OUT, STAND_DB, launchChromium, sh, mkdirp, writeJson } from './lib.mjs';
import { COMPANY, SUPPLIERS, CATALOG, CATALOG_GROUPS, INVOICES, dotDate, onecNumber } from './data.mjs';

if (!/_dev$/.test(STAND_DB)) throw new Error(`Только база стенда *_dev, а не ${STAND_DB}`);
const ENV = fs.existsSync(path.join(ROOT, '.env')) ? fs.readFileSync(path.join(ROOT, '.env'), 'utf8') : '';
if (!/dev-stand/i.test(ENV)) throw new Error('.env не от дев-стенда — запустите bash .claude/skills/dev-stand/stand.sh');

// ИНН в примерах — только с неверной контрольной цифрой (за ними нет настоящих организаций).
function innValid(inn) {
  const d = inn.split('').map(Number);
  const k = (c) => c.reduce((a, w, i) => a + w * d[i], 0) % 11 % 10;
  if (d.length === 10) return k([2, 4, 10, 3, 5, 9, 4, 6, 8]) === d[9];
  if (d.length === 12) return k([7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === d[10] && k([3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === d[11];
  return false;
}
for (const inn of [COMPANY.inn, ...Object.values(SUPPLIERS).map((s) => s.inn)]) {
  if (innValid(inn)) throw new Error(`ИНН ${inn} выглядит настоящим — нужен вымышленный`);
}

const sql = (strings, ...vals) => strings.reduce((a, s, i) => a + s + (i < vals.length ? lit(vals[i]) : ''), '');
function lit(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (v && v.raw) return v.raw;
  return `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}
const raw = (s) => ({ raw: s });

const PROCESSED = mkdirp(path.join(ROOT, 'data/processed'));
const BUYER = { name: COMPANY.name, inn: COMPANY.inn, address: 'г. Москва, Липовая аллея, д. 5' };
const SHORT = { green: 'ЗЕЛЁНЫЙ РЯД', dairy: 'МОЛОЧНЫЙ ДВОР', pack: 'ПОЛИМЕР ПАК', bread: 'ХЛЕБНАЯ ЛИНИЯ' };

/** «Сканы» бумажных накладных (кроме XML) и рамки полей на них. */
async function renderScans() {
  const browser = await launchChromium();
  const regions = {};
  try {
    const page = await browser.newPage({ viewport: { width: 1240, height: 1754 }, deviceScaleFactor: 1.5 });
    for (const inv of INVOICES) {
      if (inv.engine === 'xml_upd') continue;
      await page.goto(`file://${path.join(HERE, 'scan.html')}`);
      await page.evaluate((D) => window.setup(D), {
        number: inv.number, dateDot: dotDate(inv.date), total: inv.total, vat: inv.vat, items: inv.items,
        supplier: { ...inv.supplier, short: SHORT[Object.keys(SUPPLIERS).find((k) => SUPPLIERS[k] === inv.supplier)] },
        buyer: BUYER, basis: 'Договор поставки № 14/26 от 12.01.2026', contractNo: '14/26', contractDate: '12.01.2026',
      });
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: path.join(PROCESSED, inv.file), type: 'jpeg', quality: 86 });
      // Копия для ролика и листовки: data/processed — каталог стенда, его чистит своя логика.
      fs.copyFileSync(path.join(PROCESSED, inv.file), path.join(mkdirp(path.join(OUT, 'scans')), inv.file));
      regions[inv.key] = await page.evaluate(() => window.regions());
    }
  } finally {
    await browser.close();
  }
  writeJson(path.join(OUT, 'scan-regions.json'), regions);
  return regions;
}

function buildSql(regions) {
  const out = [];
  const U = '@promo_user';
  out.push('SET NAMES utf8mb4;');
  out.push(sql`INSERT INTO users (username, password_hash, api_key, role, notify_events, company_name, tariff_plan)
    SELECT ${COMPANY.username}, 'promo-no-password-login', ${COMPANY.apiKey}, 'user',
      '["invoice_recognized","suspicious_total","elevated_prices","sent_to_1c"]', ${COMPANY.name}, 'beta'
    FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM users WHERE username = ${COMPANY.username});`);
  out.push(sql`SET ${raw(U)} = (SELECT id FROM users WHERE username = ${COMPANY.username});`);
  out.push(sql`UPDATE users SET api_key = ${COMPANY.apiKey}, company_name = ${COMPANY.name}, units_all_kg = 0 WHERE id = ${raw(U)};`);

  // Чистый лист: всё этой компании (и только её).
  const invIds = `SELECT id FROM invoices WHERE owner_user_id = ${U}`;
  for (const t of ['edit_log', 'recognition_jobs', 'integration_events', 'notification_sends', 'deleted_invoices']) {
    out.push(`DELETE FROM ${t} WHERE invoice_id IN (${invIds});`);
  }
  out.push(`DELETE FROM invoices WHERE owner_user_id = ${U};`);
  for (const t of ['onec_nomenclature_cards', 'supplier_cards', 'nomenclature_mapping_cards', 'nomenclature_price_stat_cards',
    'mapping_rejections', 'item_unit_rules', 'rule_proposals', 'new_item_requests', 'deleted_invoices', 'owner_alerts',
    'edit_log', 'integration_events', 'queue_reocr_results', 'supplier_nomenclature_mapping_cards', 'ocr_correction_cards']) {
    out.push(`DELETE FROM ${t} WHERE owner_user_id = ${U};`);
  }

  // Справочник 1С: группы и позиции.
  for (const g of CATALOG_GROUPS) {
    out.push(sql`INSERT INTO onec_nomenclature_cards (owner_user_id, guid, name, is_folder) VALUES (${raw(U)}, ${g.guid}, ${g.name}, 1);`);
  }
  for (const c of CATALOG) {
    const parent = CATALOG_GROUPS.find((g) => g.name === c.group).guid;
    out.push(sql`INSERT INTO onec_nomenclature_cards (owner_user_id, guid, name, unit, parent_guid, is_weighted)
      VALUES (${raw(U)}, ${c.guid}, ${c.name}, ${c.unit}, ${parent}, ${c.unit === 'кг' ? 1 : 0});`);
  }

  // Поставщики — подтверждённые карточки с реквизитами.
  for (const s of Object.values(SUPPLIERS)) {
    out.push(sql`INSERT INTO supplier_cards (owner_user_id, inn, name, kpp, account, bank_bic, bank_corr_account, bank_name, address, verified, source, payment_terms_days)
      VALUES (${raw(U)}, ${s.inn}, ${s.name}, ${s.kpp}, ${s.account}, '044525225', '30101810400000000225', 'ПАО Сбербанк', ${s.address}, 1, 'manual', 7);`);
  }

  // Подтверждённые пары «как напечатано → позиция 1С» (память подбора).
  const pairs = new Map();
  for (const inv of INVOICES) {
    for (const r of inv.items) {
      if (!r.guid) continue;
      const key = r.printed.toLowerCase();
      const p = pairs.get(key) || { r, supplier: inv.supplier.name, seen: 0 };
      p.seen += 1;
      pairs.set(key, p);
    }
  }
  for (const { r, supplier, seen } of pairs.values()) {
    out.push(sql`INSERT INTO nomenclature_mapping_cards (owner_user_id, scanned_name, mapped_name_1c, default_unit, approved, onec_guid,
        times_seen, last_seen_supplier, last_seen_at, source, confirmed_at, name_key)
      VALUES (${raw(U)}, ${r.printed}, ${r.mapped}, ${r.unit}, 1, ${r.guid}, ${seen + 3}, ${supplier}, '2026-10-21 10:42:41', 'manual',
        '2026-10-01 12:00:00', ${r.printed.toLowerCase().replace(/[^a-zа-яё0-9]+/g, ' ').trim()});`);
  }

  // Накладные.
  for (const inv of INVOICES) {
    const sent = inv.state === 'sent';
    const checked = sent ? 1 : 0;
    const filePath = inv.engine === 'xml_upd' ? path.join(PROCESSED, inv.file) : path.join(PROCESSED, inv.file);
    out.push(sql`INSERT INTO invoices (owner_user_id, file_name, file_path, status, invoice_type, invoice_number, invoice_date,
        supplier, supplier_inn, supplier_kpp, supplier_bik, supplier_account, supplier_corr_account, supplier_address,
        total_sum, vat_sum, ocr_engine, upload_source, created_at, recognized_at, items_total_mismatch,
        approved_for_1c, approved_at, onec_pulled_at, sent_at, onec_status, onec_document_ref, onec_updated_at,
        attr_checked_number, attr_checked_date, attr_checked_supplier, attr_checked_total, attr_checked_vat, attr_checked_vat_rate,
        supplier_match, supplier_inn_ocr, supplier_name_ocr, pages_confirmed, read_at)
      VALUES (${raw(U)}, ${inv.file}, ${filePath}, ${sent ? 'sent_to_1c' : 'processed'}, ${inv.type}, ${inv.number}, ${inv.date},
        ${inv.supplier.name}, ${inv.supplier.inn}, ${inv.supplier.kpp}, '044525225', ${inv.supplier.account}, '30101810400000000225', ${inv.supplier.address},
        ${inv.total}, ${inv.vat}, ${inv.engine || 'gpt_api'}, ${inv.source}, ${inv.created}, ${inv.recognized}, ${inv.state === 'mismatch' ? 1 : 0},
        ${sent ? 1 : 0}, ${sent ? raw(`${lit(inv.recognized)} + INTERVAL 20 MINUTE`) : null}, ${sent ? raw(`${lit(inv.recognized)} + INTERVAL 21 MINUTE`) : null},
        ${sent ? raw(`${lit(inv.recognized)} + INTERVAL 22 MINUTE`) : null}, ${sent ? 'posted' : 'not_sent'},
        ${sent ? `Приходная накладная ${onecNumber(inv)}` : null}, ${sent ? raw(`${lit(inv.recognized)} + INTERVAL 22 MINUTE`) : null},
        ${checked}, ${checked}, ${checked}, ${checked}, ${checked}, ${checked},
        'inn', ${inv.supplier.inn}, ${inv.supplier.name}, 0, ${sent || inv.state === 'mismatch' ? raw(lit(inv.recognized)) : null});`);
    out.push('SET @inv = LAST_INSERT_ID();');
    for (const r of inv.items) {
      out.push(sql`INSERT INTO invoice_items (invoice_id, row_no, original_name, mapped_name, onec_guid, mapping_confidence, quantity, unit, price, total, vat_rate,
          raw_quantity, raw_unit, raw_price, raw_total, conv_source, conv_factor)
        VALUES (@inv, ${r.row_no}, ${r.printed}, ${r.mapped}, ${r.guid}, 1, ${r.quantity}, ${r.unit}, ${r.price}, ${r.total}, ${r.vat_rate},
          ${r.quantity}, ${r.unit}, ${r.price}, ${r.total}, 'same', 1);`);
    }
    // Рамки полей на скане — для «Сверить со сканом».
    const regs = regions[inv.key] || [];
    const header = { 'header:invoice_number': 1, 'header:invoice_date': 1, 'header:supplier': 1, 'header:supplier_inn': 1, 'header:total_sum': 1, 'header:vat_sum': 1 };
    for (const g of regs) {
      let target = null;
      if (header[g.key]) target = lit(g.key);
      const m = /^(row|qty|unit|price|total):(\d+)$/.exec(g.key);
      if (m) {
        const field = { row: 'row', qty: 'quantity', unit: 'unit', price: 'price', total: 'total' }[m[1]];
        target = `CONCAT('item:', (SELECT id FROM invoice_items WHERE invoice_id = @inv AND row_no = ${Number(m[2])}), ':${field}')`;
      }
      if (!target) continue;
      out.push(`INSERT INTO invoice_source_regions (invoice_id, filename, target_key, x, y, width, height, printed_text, origin)
        VALUES (@inv, ${lit(inv.file)}, ${target}, ${g.x.toFixed(5)}, ${g.y.toFixed(5)}, ${g.width.toFixed(5)}, ${g.height.toFixed(5)}, ${lit(g.text.slice(0, 500))}, 'ai');`);
    }
    if (inv.pay) {
      out.push(sql`INSERT INTO sber_payments (invoice_id, external_id, status, payment_purpose, amount, payer_account, payee_inn, bank_status, bank_status_at, created_at)
        VALUES (@inv, ${`promo-${inv.number}`}, 'created', ${`Оплата по накладной № ${inv.number} от ${dotDate(inv.date)}, в т.ч. НДС`}, ${inv.total},
          '40702810000000000021', ${inv.supplier.inn}, ${inv.pay === 'paid' ? 'IMPLEMENTED' : null},
          ${inv.pay === 'paid' ? raw(`${lit(inv.recognized)} + INTERVAL 1 DAY`) : null}, ${raw(`${lit(inv.recognized)} + INTERVAL 30 MINUTE`)});`);
    }
  }
  out.push(sql`SELECT ${raw(U)} AS promo_user_id;`);
  return `${out.join('\n')}\n`;
}

async function main() {
  mkdirp(OUT);
  const regions = await renderScans();
  const text = buildSql(regions);
  fs.writeFileSync(path.join(OUT, 'seed.sql'), text);
  const res = sh('mariadb', ['--protocol=socket', '--default-character-set=utf8mb4', '-uroot', '-N', STAND_DB], { input: text });
  console.log(`Компания «Кафе Липа» на стенде: пользователь id ${res.trim()}, ключ API ${COMPANY.apiKey}`);
  console.log(`Накладных: ${INVOICES.length}; № ${INVOICES[0].number} на ${INVOICES[0].total} ₽, НДС ${INVOICES[0].vat}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
