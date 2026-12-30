interface BankDetails {
  supplier_bik?: string | null;
  supplier_bank_name?: string | null;
}

export function normalizeBankName(value: unknown): string | null {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  return !name || /^(?:null|банк|банк получателя)$/i.test(name) || name.length > 512 ? null : name;
}

/** У продолжения документа и карточки может быть другой банк. */
export function bankNameForBik(source: BankDetails, bik: string | null | undefined): string | undefined {
  if (bik && bik !== source.supplier_bik) return undefined;
  return normalizeBankName(source.supplier_bank_name) ?? undefined;
}

/** В старых счетах название не входило в результат распознавания. Принимаем
 * только явное название банка непосредственно перед известным БИК продавца. */
export function bankNameBeforeBik(text: string, bik: string): string | null {
  if (!/^\d{9}$/.test(bik)) return null;
  const marker = new RegExp('БИК(?:\\s+банка)?\\s*(?::\\s*)?' + bik + '(?!\\d)', 'i');
  const index = text.search(marker);
  if (index < 0) return null;
  const before = text.slice(0, index).trimEnd();
  const line = before.slice(Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r')) + 1).trim();
  const name = line.replace(/^банк\s+(?:получателя|продавца|поставщика)\s*:?\s*|^банк\s*:\s*/i, '')
    .replace(/[,;|]\s*$/, '');
  if (!/банк(?![а-яё])|втб/i.test(name)
      || /плательщик|покупател|получател|продавец|поставщик|ИНН|КПП|БИК|сч[её]т|\d{9}/i.test(name)) return null;
  return normalizeBankName(name);
}
