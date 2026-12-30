export interface PurposeContext {
  invoice_number: string | null;
  invoice_date: string | null; // ISO YYYY-MM-DD
  total_sum: number | null;
  vat_sum: number | null;
  vat_rate: number | null;
  supplier: string | null;
  invoice_type?: string | null;
  items?: readonly { original_name: string; vat_rate: number | null }[];
  contract_number?: string | null;
  contract_date?: string | null;
}

const MAX_PURPOSE = 210;
// Старая строка до сих пор является DEFAULT в users. Личные шаблоны оставляем как есть.
const LEGACY_TEMPLATE = 'Оплата по накладной № {invoice_number} от {invoice_date_dot}, {vat_clause}';
export const DEFAULT_PURPOSE_TEMPLATE = 'Оплата по {document} №{invoice_number} от {invoice_date_long}{subject}{contract}, {vat_clause}';

export function effectivePurposeTemplate(saved: string | null): string {
  return !saved?.trim() || saved.trim() === LEGACY_TEMPLATE ? DEFAULT_PURPOSE_TEMPLATE : saved;
}

const DOCUMENTS = new Map([
  ['счет_на_оплату', 'счёту'], ['торг_12', 'накладной'], ['упд', 'УПД'],
  ['счет_фактура', 'счёту-фактуре'], ['акт', 'акту'], ['кассовый_чек', 'кассовому чеку'],
  ['авансовый_отчет', 'авансовому отчёту'],
]);

const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

function longDate(iso: string | null): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
  if (!m || !MONTHS[+m[2] - 1]) return formatDateDot(iso);
  return `${+m[3]} ${MONTHS[+m[2] - 1]} ${m[1]} г.`;
}

// Склоняем только знакомые формулировки услуг. Произвольные товарные названия,
// артикулы и марки из документа оставляем в исходной форме.
function serviceName(name: string): string | null {
  const parts = name.split(/,\s*/);
  const result: string[] = [];
  for (const part of parts) {
    const m = /^(услуг[аи]|[а-яё-]+ые (?:услуги|работы)|работы|аренда|доставка|перевозка|разработка|подписка|уборка|настройка|техподдержка|техническая поддержка|ремонт|монтаж|доступ|хостинг|администрирование|обслуживание|сопровождение|предоставление|выполнение|оказание|размещение|обучение|продление|изготовление)(?![а-яё])/i.exec(part);
    if (!m) return null;
    const word = m[1].toLowerCase().replace(/^техническая /, 'техническую ').replace(/а$/, 'у');
    result.push(word + part.slice(m[1].length));
  }
  return result.join(', ');
}

function paymentSubject(items: PurposeContext['items'], limit: number): string {
  if (!items?.length || limit < 12) return '';
  const names = new Map<string, string>();
  for (const item of items) {
    const name = sanitizePurpose(item.original_name || '').replace(/\s+/g, ' ').trim().replace(/[.,;]+$/, '');
    const key = name.toLowerCase();
    if (name && !names.has(key)) names.set(key, name);
  }
  const labels = [...names.values()];
  if (!labels.length) return '';
  const services = labels.map(serviceName);
  if (labels.length === 1 && services[0] && services[0].length + 4 <= limit) return ' за ' + services[0];
  if (labels.length === 1 && labels[0].length + 6 <= limit) return ` за "${labels[0]}"`;
  const kind = services.every(Boolean) ? 'услуги' : services.some(Boolean) ? 'товары и услуги'
    : labels.length === 1 ? 'товар' : 'товары';
  const prefix = ' за ' + kind;
  const all = `${prefix} (${labels.join(', ')})`;
  if (all.length <= limit) return all;
  // В длинных списках оставляем место для нескольких разных позиций и отметки о пропуске.
  const width = Math.max(12, Math.floor((limit - prefix.length - 12) / Math.min(labels.length, 3)));
  const shown: string[] = [];
  for (const name of labels) {
    const short = name.length <= width ? name : name.slice(0, width - 3).replace(/\s+\S*$/, '') + '...';
    const tail = shown.length + 1 < labels.length ? ' и др.' : '';
    if (`${prefix} (${[...shown, short].join(', ')}${tail})`.length > limit) break;
    shown.push(short);
  }
  if (!shown.length) return prefix.length <= limit ? prefix : '';
  return `${prefix} (${shown.join(', ')}${shown.length < labels.length ? ' и др.' : ''})`;
}

function formatVatClause(ctx: PurposeContext): string {
  if (ctx.vat_sum === null || ctx.vat_sum <= 0) return 'Без НДС';
  const rate = ctx.items?.some(i => i.vat_rate !== ctx.vat_rate) ? null : ctx.vat_rate;
  const amt = ctx.vat_sum.toFixed(2);
  return `в т.ч. НДС${rate ? ' ' + rate + '%' : ''} — ${amt} руб.`;
}

function formatDateDot(iso: string | null): string {
  if (!iso) return 'б/д';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return iso;
  return `${m[3]}.${m[2]}.${m[1]}`;
}

export function renderPurpose(template: string, ctx: PurposeContext): string {
  const subs: Record<string, string> = {
    document: DOCUMENTS.get(ctx.invoice_type || '') ?? 'документу',
    invoice_date_long: longDate(ctx.invoice_date),
    subject: '',
    contract: ctx.contract_number
      ? `, договор ${ctx.contract_number === 'б/н' ? 'б/н' : '№' + ctx.contract_number}${ctx.contract_date ? ' от ' + formatDateDot(ctx.contract_date) : ''}` : '',
    invoice_number: ctx.invoice_number ?? 'б/н',
    invoice_date_dot: formatDateDot(ctx.invoice_date),
    invoice_date_iso: ctx.invoice_date ?? 'б/д',
    total: ctx.total_sum?.toFixed(2) ?? '0.00',
    vat_amount: ctx.vat_sum?.toFixed(2) ?? '0.00',
    vat_rate: ctx.vat_rate?.toString() ?? '0',
    supplier: ctx.supplier ?? '',
    vat_clause: formatVatClause(ctx),
  };
  const automatic = template === DEFAULT_PURPOSE_TEMPLATE;
  if (automatic) {
    if (!ctx.invoice_number) template = template.replace(' №{invoice_number}', '');
    else subs.invoice_number = ctx.invoice_number.replace(/^№\s*/, '');
    if (!ctx.invoice_date) template = template.replace(' от {invoice_date_long}', '');
  }
  const fill = () => template.replace(/\{(\w+)\}/g, (_m, key) =>
    Object.prototype.hasOwnProperty.call(subs, key) ? subs[key] : `{${key}}`,
  );
  // Сначала резервируем место под основание, договор и НДС.
  if (automatic && fill().length > MAX_PURPOSE) {
    const excess = fill().length - MAX_PURPOSE;
    subs.invoice_number = subs.invoice_number.slice(0, Math.max(0, subs.invoice_number.length - excess - 3)) + '...';
  }
  const slots = template.match(/\{subject\}/g)?.length || 0;
  if (slots) {
    const room = Math.floor((MAX_PURPOSE - fill().length) / slots);
    subs.subject = paymentSubject(ctx.items, room);
  }
  let out = sanitizePurpose(fill());
  if (out.length > MAX_PURPOSE) {
    out = out.slice(0, MAX_PURPOSE - 3) + '...';
  }
  return out;
}

export function sanitizePurpose(s: string): string {
  return s
    .replace(/[«»“”„]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/ /g, ' ')
    .replace(/[—–]/g, '-');
}
