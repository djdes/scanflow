import { canonUnit, type ConvertResult, type RawLine } from './unitConverter';

export const MAG_OWNER = 1;

/** Материалы, которые MAG покупает поштучно. «Молоко в бутылке»,
 * «банка томатов» и «масло в канистре» остаются продуктами. */
export function isMagSupply(owner: number | null, name: string): boolean {
  if (owner !== MAG_OWNER) return false;
  const s = name.toLowerCase().replace(/ё/g, 'е').trim().replace(/\s+/g, ' ');
  return /^(?:пакет(?:ы|ик)?\s+(?:крафт|бумаж|фасов|пнд|пвд|для|майк|с руч|[0-9])|бутылк[аи]\s+(?:пэт|стекл|пласт|прозр|с крышк)|контейнер|крышк|стакан|лоток|лотки|плошк|банк[аи]\s+(?:[«"]?плошк|с крыш|пэт|пп|под )|соусник|подложк|фасовк|перчатк|салфетк|фольг|пленк|пергамент|тряпк|мусорн[а-я]* меш|мешк[иа] для мусора|набор (?:столовых приборов|посуды)|комплект приборов)/u.test(s)
    || /(?:бумажн[а-я]* (?:пакет|полотен|стакан)|туалетн[а-я]* бумаг|бумаг[аи] туалетн|полотенц[а-я]* бумажн|для мытья (?:посуд|стек|полов)|моющ[а-я]* средств|средств[ао] для (?:стек|посуд|чистки|уборки)|нитрилов[а-я]* перчатк)/u.test(s);
}

export function supplyDimensions(s: string): string | undefined {
  return s.match(/\d+(?:\s*[*xх×/]\s*\d+){1,2}/iu)?.[0].replace(/\D+/g, 'x');
}

export function magSupplyConflict(name: string, card: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/ё/g, 'е');
  const a = norm(name), b = norm(card);
  const x = supplyDimensions(a), y = supplyDimensions(b);
  if (x && /фасовк|фасовоч|лоток|лотки|контейнер|пакет|пленк/.test(a)) {
    if (y && x !== y) return true;
    if (!y && /фасовк|пленк|пакет.*ручк/.test(a)) return true;
  }
  if (/^фасовк/.test(a) && !/^фасовк/.test(b)) return true;
  if (/^тряпк/.test(a) && (!/тряпк/.test(b) || (/рулон/.test(a) && !/рулон/.test(b)))) return true;
  if (/^бутылк/.test(a) && !/бутылк/.test(b)) return true;
  if (/^салфетк/.test(a) && !/салфетк/.test(b)) return true;
  if (/черн/.test(a) && /прозр|голуб/.test(b) || /прозр/.test(a) && /черн/.test(b)) return true;
  if (/перчат/.test(a)) {
    const size = (s: string) => s.replace(/м/g, 'm').match(/(?:^|[\s(])(xxl|xl|xs|s|m|l)(?=[\s),.]|$)/)?.[1];
    if (!/перчат/.test(b) || (size(a) && size(a) !== size(b))) return true;
  }
  if (/аквалон|зеленое яблоко/.test(a) && !/аквалон|зеленое яблоко/.test(b)) return true;
  if (/прогресс/.test(a) && !/прогресс/.test(b)) return true;
  if (/лама сноу|lama snow/.test(a) && !/лама сноу|lama snow/.test(b)) return true;
  if (/туалетн|полотен/.test(a)) {
    if (/туалетн/.test(a) ? !/туалетн/.test(b) : !/полотен/.test(b)) return true;
    const length = (s: string) => s.match(/(\d+)\s*м(?![а-я])/)?.[1];
    if (length(a) && length(b) !== length(a)) return true;
  }
  return false;
}

// Считаем только явно напечатанное вложение. 17 г и 0,3 л у пустой
// бутылки, 55 листов у салфеток и 1230Г в модели банки не задают вес закупки.
function supplyFactor(name: string, from: string, to: string): number | null {
  if (from === to) return 1;
  const edges = new Map<string, { count: number; unit: string }>();
  const nested = /(\d+)\s*(шт(?:ук)?|рул|пач|упак|уп|бут)\.?\s*\/\s*(упак|уп|короб|кор|меш|ящ|рул|блок)(?![а-я])/giu;
  for (const [, digits, inner, outer] of name.matchAll(nested)) {
    const unit = canonUnit(inner)!.unit, pack = canonUnit(outer)!.unit;
    const count = Number(digits);
    if (!count || count > 100000 || edges.has(pack)) return null;
    edges.set(pack, { count, unit });
  }
  // OCR может сохранить «кор» как «уп». Допускаем только однозначную этикетку.
  let unit = from === 'упак' && edges.size === 1 && edges.get('кор')?.unit === 'шт' ? 'кор' : from;
  let factor = 1;
  while (unit !== to && edges.has(unit)) {
    const entry = edges.get(unit)!;
    edges.delete(unit);
    factor *= entry.count;
    unit = entry.unit;
  }
  if (factor > 100000 || (unit === from && factor > 1)) return null;
  if (unit === to) return factor;
  if (to === 'шт' && (['пач', 'рул', 'бут', 'бан', 'компл'].includes(unit)
      || (unit === 'упак' && /(?:набор|комплект).*(?:прибор|посуд)/iu.test(name)))) return factor;
  return null;
}

export function convertMagSupply(raw: RawLine, name: string, targetUnit: string | null,
  rule?: { target_unit: string; factor: number; source: string } | null): ConvertResult {
  const from = canonUnit(raw.unit), to = canonUnit(targetUnit);
  const q = raw.quantity;
  const counted = from?.cls === 'count' && to?.cls === 'count';
  const printed = counted ? supplyFactor(name, from.unit, to.unit) : null;
  const factor = printed ?? (counted && rule?.source === 'user' && canonUnit(rule.target_unit)?.unit === to.unit
    ? rule.factor : null);
  if (!factor || factor <= 0 || !q || q <= 0 || !Number.isSafeInteger(q * factor)) {
    return { ...raw, factor: 1, source: 'none', note: null, flag: 'unit_mismatch',
      flagNote: 'Сверьте карточку и количество в упаковке. Сохранены единицы из накладной.' };
  }
  const quantity = q * factor;
  return {
    quantity, unit: targetUnit, total: raw.total,
    price: raw.total != null ? Math.round(raw.total / quantity * 10000) / 10000 : raw.price == null ? null : raw.price / factor,
    factor, source: printed == null ? 'rule' : factor === 1 ? 'same' : 'name_count',
    note: factor === 1 ? null : q + ' ' + raw.unit + ' × ' + factor + ' = ' + quantity + ' ' + targetUnit,
    flag: null, flagNote: null,
  };
}
