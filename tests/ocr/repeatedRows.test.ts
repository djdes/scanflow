import { describe, expect, it } from 'vitest';
import { removeVerifiedRepeatedRows } from '../../src/ocr/repeatedRows';
import { mergeStructuredPageTextWithReport } from '../../src/ocr/mergeStructuredPages';
import { mergeLostData } from '../../src/services/mergeDecision';
import { rowAlignmentProblems } from '../../src/ocr/invoiceValidator';
import type { ParsedInvoiceData } from '../../src/ocr/types';

const page = (): ParsedInvoiceData => ({
  invoice_number: 'REPEATED-PHOTO', total_sum: 10500,
  items: Array.from({ length: 14 }, (_, i) => ({
    row_no: i + 1, name: `Товар ${i + 1}`, quantity: i + 1, unit: 'кг',
    price: 100, total: (i + 1) * 100, vat_rate: 10, catalog_idx: i + 20, pack_size: null,
  })),
});

describe('verified repeated OCR rows', () => {
  it('turns the repeated 1–14 reading into 14 complete rows, preserving each catalog choice', () => {
    const source = page();
    const doubled = { ...source, items: [...source.items, ...source.items.map(it => ({ ...it }))] };
    const repaired = removeVerifiedRepeatedRows(doubled);
    expect(repaired.items).toEqual(source.items);
    expect(repaired.items[0]).toBe(source.items[0]);
    expect(rowAlignmentProblems(repaired.items)).toEqual([]);
    expect(doubled.items).toHaveLength(28);
  });

  it('also handles overlapping photos and does not let the loss guard reintroduce duplicates', () => {
    const source = page();
    const first = { ...source, total_sum: undefined, items: source.items.slice(0, 10) };
    const last = { ...source, items: source.items.slice(8) };
    const report = mergeStructuredPageTextWithReport([first, last].map(p => JSON.stringify(p)).join('--- СТРАНИЦА ---'), 2)!;
    const merged = report.data;
    expect(report.repeatedRows).toBe(2);
    expect(merged.items).toEqual(source.items);
    expect(mergeStructuredPageTextWithReport([last, first].map(p => JSON.stringify(p)).join('--- СТРАНИЦА ---'), 2)?.data.items).toEqual(source.items);
    const footprints = [{ itemCount: 10, totalSum: null }, { itemCount: 6, totalSum: source.total_sum! }];
    expect(mergeLostData(footprints, { itemCount: merged.items.length, totalSum: merged.total_sum! }, report.repeatedRows)).toBe(false);
    expect(mergeLostData(footprints, { itemCount: 13, totalSum: merged.total_sum! }, report.repeatedRows)).toBe(true);
  });

  it('does not remove actual repeated goods when both copies contribute to the printed total', () => {
    const source = page();
    const actual = { ...source, total_sum: 21000, items: [...source.items, ...source.items] };
    expect(removeVerifiedRepeatedRows(actual)).toBe(actual);
    const distinctRows = { ...source, items: source.items.map(it => ({ ...it, name: 'Одинаковый товар' })) };
    expect(removeVerifiedRepeatedRows(distinctRows)).toBe(distinctRows);
  });

  it('keeps ambiguous readings, conflicting catalog choices and missing evidence for repair', () => {
    for (const change of [
      { name: 'Другой товар' }, { quantity: 50 }, { unit: 'шт' }, { price: 500 },
      { total: 999 }, { vat_rate: 22 }, { pack_size: 12 }, { catalog_idx: 99 },
    ]) {
      const source = page();
      const data = { ...source, items: [...source.items, { ...source.items[0], ...change }] };
      expect(removeVerifiedRepeatedRows(data)).toBe(data);
    }
    for (const total_sum of [undefined, 0, 100000]) {
      const source = page();
      const data = { ...source, total_sum, items: [...source.items, ...source.items] };
      expect(removeVerifiedRepeatedRows(data)).toBe(data);
    }
    const source = page();
    const unnumbered = { ...source, items: [...source.items, ...source.items].map(it => ({ ...it, row_no: undefined })) };
    expect(removeVerifiedRepeatedRows(unnumbered)).toBe(unnumbered);
  });
});
