import { onecNomenclatureRepo, type OnecNomenclatureRow } from '../database/repositories/onecNomenclatureRepo';
import { isMagSupply, magSupplyConflict, MAG_OWNER } from './magSupplies';
import { canonUnit } from './unitConverter';

// В MAG заготовки производят сами. Каталог для ручного выбора остаётся полным.
export { MAG_OWNER };
const semiFinished = /(?:^|[^\p{L}\p{N}])(?:п\s*[./-]?\s*ф|полуфабрикат[а-яё]*)(?![\p{L}\p{N}])/iu;

export function isSemiFinished(name?: string | null): boolean {
  return !!name && semiFinished.test(name);
}

// «Огурцы» и «Огурцы солёные» могут быть соседними строками одного счёта.
// После исключения ПФ популярность обычных солений тоже не должна их склеить.
function preservation(name: string): string {
  return name.toLowerCase().replace(/ё/g, 'е')
    .match(/(?:^|[^а-я])(малосол|солен|марин|консерв|конс\.|квашен|жарен)/)?.[1] ?? '';
}

export function purchaseNameAllowed(owner: number, scanned: string, name: string, unit?: string | null): boolean {
  if (owner !== MAG_OWNER) return true;
  if (isSemiFinished(name)) return false;
  if (isMagSupply(owner, scanned) && (magSupplyConflict(scanned, name)
      || canonUnit(unit)?.cls !== 'count')) return false;
  if (/йогуртов/iu.test(scanned) && /сгущ[её]н/iu.test(name)) return false;
  // В каталоге встречается и сок лимона. Его частота в рецептах
  // не должна менять целый плод из накладной на сок.
  if (/^\s*лимон(?:ы|а)?(?:\s|$)/iu.test(scanned) && !/сок/iu.test(scanned) && /сок/iu.test(name)) return false;
  if (/огур[ецч]|шампиньон/iu.test(scanned) && /огур[ецч]|шампиньон/iu.test(name)) {
    return preservation(scanned) === preservation(name);
  }
  return true;
}

/** Сохранённые правила могут указывать на карточку, которую перенесли в ПФ. */
export async function purchaseCardAllowed(owner: number, scanned: string, row: OnecNomenclatureRow): Promise<boolean> {
  if (owner !== MAG_OWNER) return true;
  if (!purchaseNameAllowed(owner, scanned, row.name, row.unit) || isSemiFinished(row.full_name)) return false;
  if (!row.parent_guid) return true;
  const parent = await onecNomenclatureRepo.getByGuid(row.parent_guid, owner);
  return !isSemiFinished(parent?.name);
}
