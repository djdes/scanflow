import type { ParsedInvoiceData, ParsedInvoiceItem } from './types';

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const normalized = (s: string) => s.toLocaleLowerCase('ru-RU').replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();

/** Remove repeated readings of a printed row only when the printed total proves it.
 * Names alone are never evidence: separate deliveries/batches can have identical goods.
 * Keep the whole original item, including its catalog choice and packaging hint.
 */
export function removeVerifiedRepeatedRows(data: ParsedInvoiceData): ParsedInvoiceData {
  if (!finite(data.total_sum) || data.total_sum <= 0 || data.items.length < 2) return data;
  const seen = new Map<number, ParsedInvoiceItem>();
  const items: ParsedInvoiceItem[] = [];
  for (const item of data.items) {
    // Missing numbers, negative/zero lines and conflicting readings need a human/repair.
    if (!Number.isInteger(item.row_no) || (item.row_no as number) <= 0
      || !finite(item.quantity) || item.quantity <= 0
      || !finite(item.price) || item.price < 0 || !finite(item.total) || item.total <= 0
      || typeof item.name !== 'string' || !item.name.trim()
      || typeof item.unit !== 'string' || !item.unit.trim()) return data;
    const previous = seen.get(item.row_no as number);
    if (previous) {
      if (normalized(previous.name) !== normalized(item.name)
        || previous.quantity !== item.quantity || previous.price !== item.price
        || previous.total !== item.total || normalized(previous.unit!) !== normalized(item.unit)
        || (previous.vat_rate ?? null) !== (item.vat_rate ?? null)
        || (previous.pack_size ?? null) !== (item.pack_size ?? null)
        || (previous.catalog_idx ?? null) !== (item.catalog_idx ?? null)) return data;
    } else {
      seen.set(item.row_no as number, item);
      items.push(item);
    }
  }
  if (items.length === data.items.length) return data;
  const sum = (list: ParsedInvoiceItem[]) => list.reduce((acc, item) => acc + item.total!, 0);
  // Only rounding tolerance; a broad percentage could erase a real inexpensive line.
  const tolerance = 0.01 * items.length + 0.001;
  if (Math.abs(sum(items) - data.total_sum) > tolerance
    || Math.abs(sum(data.items) - data.total_sum) <= tolerance) return data;
  return { ...data, items: items.sort((a, b) => a.row_no! - b.row_no!) };
}
