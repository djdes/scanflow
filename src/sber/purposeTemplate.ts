import { FOOD_GROUPS, inferPaymentGroup, normalizePaymentGroup } from '../ocr/paymentGroup';

export interface PurposeContext {
  invoice_number: string | null;
  invoice_date: string | null; // ISO YYYY-MM-DD
  total_sum: number | null;
  vat_sum: number | null;
  vat_rate: number | null;
  supplier: string | null;
  invoice_type?: string | null;
  items?: readonly { original_name: string; vat_rate: number | null; payment_group?: string | null }[];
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

// Для отдельной услуги сохраняем конкретику и склоняем знакомые формулировки.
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

// Если определить группу не удалось, берём только короткое название.
// Пропускаем упаковку, марки в кавычках и целиком токены вроде М-42 и 100мл.
function shortName(name: string): string {
  const clean = name.replace(/\([^)]*\)|"[^"]*"|\[[^\]]*\]/g, ' ');
  const words = (clean.toLowerCase().match(/[\p{L}\p{N}-]+/gu) ?? []).filter(word =>
    word.length >= 3 && word.length <= 24 && /^\p{L}+(?:-\p{L}+)*$/u.test(word)
    && !/^(?:код|sku|арт|артикул|гост|ндс|без|для|руб|штук[аи]?|упак|пач|кор|компл|грамм|литр|сорт|размер|модель|товар|позиция)$/.test(word));
  if (!words.length) return '';
  const count = /(?:ое|ая|ый|ий|ые|ие|яя|ее)$/.test(words[0]) ? 2 : 1;
  return words.slice(0, count).join(' ');
}

const foodGroups = new Set<string>(FOOD_GROUPS);
const accusative = new Map([
  ['бытовая химия', 'бытовую химию'], ['одноразовая посуда', 'одноразовую посуду'],
  ['электроника', 'электронику'], ['одежда и обувь', 'одежду и обувь'], ['косметика', 'косметику'],
]);

function paymentSubject(items: PurposeContext['items'], limit: number): string {
  if (!items?.length || limit < 10) return '';
  const goods = new Set<string>();
  const services = new Map<string, string>();
  const unknown = new Set<string>();
  for (const item of items) {
    const name = sanitizePurpose(item.original_name || '').replace(/\s+/g, ' ').trim().replace(/[.,;]+$/, '');
    const group = normalizePaymentGroup(item.payment_group) ?? inferPaymentGroup(name);
    if (group && group !== 'услуги' && group !== 'прочее') goods.add(group);
    else if (name && (group === 'услуги' || serviceName(name))) services.set(name.toLowerCase(), name);
    else if (name) unknown.add(shortName(name));
  }

  const hasGoods = goods.size + unknown.size > 0;
  if (!hasGoods && !services.size) return '';
  if (!hasGoods && services.size === 1) {
    const service = serviceName([...services.values()][0]);
    if (service && service.length + 4 <= limit) return ' за ' + service;
  }

  const foodOnly = hasGoods && !services.size && !unknown.size && [...goods].every(g => foodGroups.has(g));
  if (!foodOnly && !services.size && !unknown.size && goods.size === 1) {
    const [group] = goods;
    const phrase = ' за ' + (accusative.get(group) ?? group);
    if (phrase.length <= limit) return phrase;
  }
  const kind = foodOnly ? 'продукты питания'
    : !hasGoods ? 'услуги'
    : services.size ? 'товары и услуги' : 'товары';
  const prefix = ' за ' + kind;
  if (prefix.length > limit) return hasGoods && !services.size ? ' за товары' : '';

  if (foodOnly) goods.delete('продукты питания');
  const serviceLabels = [...services.keys()].map(s => hasGoods ? shortName(s) : s);
  const labels = [...new Set([...goods, ...unknown, ...serviceLabels].filter(Boolean))];
  // Сокращаем только по границе групп. Номер договора и НДС уже зарезервированы.
  for (let count = Math.min(labels.length, 3); count > 0; count--) {
    const list = labels.slice(0, count).join(', ') + (count < labels.length ? ' и др.' : '');
    const phrase = prefix + ' (' + list + ')';
    if (phrase.length <= limit) return phrase;
  }
  return prefix;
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
