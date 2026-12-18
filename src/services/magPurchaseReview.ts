import { getDb, type DbAdapter } from '../database/db';
import { convertMagSupply, isMagSupply, MAG_OWNER } from '../mapping/magSupplies';
import { isSemiFinished, purchaseNameAllowed } from '../mapping/purchaseCatalog';
import { canonUnit } from '../mapping/unitConverter';

interface ReviewLine {
  invoice_id: number;
  original_name: string;
  mapped_name: string | null;
  onec_guid: string | null;
  card: string | null;
  full_name: string | null;
  folder: string | null;
  card_unit: string | null;
  unit: string | null;
  quantity: number | null;
  raw_quantity: number | null;
  raw_unit: string | null;
  qty_confirmed: number;
  qty_flag: string | null;
  mapping_reason: string | null;
  conv_source: string | null;
}

// Старые сопоставления могли сохраниться до исправления подбора. Не
// переписываем документ при отправке и не даём MAG создать расходник в кг.
export async function magPurchaseReview(id: number): Promise<string | null> {
  return (await magPurchaseIssues([id], getDb())).get(id) ?? null;
}

export async function magPurchaseIssues(ids: number[], db: DbAdapter): Promise<Map<number, string>> {
  const issues = new Map<number, string>();
  if (!ids.length) return issues;
  const rows = await db.prepare(`
    SELECT i.invoice_id, i.original_name, i.mapped_name, i.onec_guid, i.unit, i.quantity, i.raw_quantity,
           i.raw_unit, i.qty_confirmed, i.qty_flag, i.mapping_reason, i.conv_source,
           c.name AS card, c.full_name, c.unit AS card_unit, p.name AS folder
    FROM invoice_items i JOIN invoices d ON d.id = i.invoice_id
    LEFT JOIN onec_nomenclature_cards c ON c.owner_user_id = d.owner_user_id AND c.guid = i.onec_guid
    LEFT JOIN onec_nomenclature_cards p ON p.owner_user_id = d.owner_user_id AND p.guid = c.parent_guid
    WHERE d.id IN (${ids.map(() => '?').join(',')}) AND d.owner_user_id = ?
    ORDER BY i.invoice_id, i.id
  `).all<ReviewLine>(...ids, MAG_OWNER);
  for (const row of rows) {
    if (issues.has(row.invoice_id)) continue;
    const name = row.original_name;
    const manual = row.mapping_reason === 'Выбрано вручную.';
    if (!manual && (isSemiFinished(row.folder) || isSemiFinished(row.full_name) || isSemiFinished(row.card ?? row.mapped_name))) {
      issues.set(row.invoice_id, 'Вместо сырья выбран полуфабрикат. Проверьте позицию «' + name + '».');
      continue;
    }
    const supply = isMagSupply(MAG_OWNER, name);
    if ((supply && (!row.card || !row.onec_guid))
        || (!manual && row.card && !purchaseNameAllowed(MAG_OWNER, name, row.card, row.card_unit))) {
      issues.set(row.invoice_id, 'Выберите подходящую карточку 1С для «' + name + '».');
      continue;
    }
    if (!supply || Number(row.qty_confirmed) === 1) continue;
    const target = canonUnit(row.card_unit);
    const expected = convertMagSupply({ quantity: row.raw_quantity, unit: row.raw_unit, total: null, price: null }, name, row.card_unit);
    if (target?.cls !== 'count' || canonUnit(row.unit)?.unit !== target.unit || row.qty_flag === 'unit_mismatch'
        || (row.raw_quantity != null && !['manual', 'rule', 'legacy_stored'].includes(row.conv_source ?? '')
          && (expected.flag || Number(expected.quantity) !== Number(row.quantity)))) {
      issues.set(row.invoice_id, 'Сверьте количество и единицу «' + name + '» с упаковкой и подтвердите строку.');
    }
  }
  return issues;
}
