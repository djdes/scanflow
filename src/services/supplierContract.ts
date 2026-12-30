export interface ContractFields {
  contract_number: string | null;
  contract_date: string | null;
}

export function contractDate(value: unknown): string | null {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value) ? value : null;
}

export function contractNumber(value: unknown): string | null {
  if (typeof value !== 'string' || /[{}\r\n]/.test(value)) return null;
  const number = value.trim().replace(/^№\s*/, '');
  return number && number.length <= 50 ? number : null;
}

// Нет полей — при обновлении не трогаем действующий договор. Оба пусты — удалить.
export function confirmedContract(body: { contract_number?: unknown; contract_date?: unknown; contract_confirmed?: unknown }):
  Partial<ContractFields> | string {
  if (body.contract_number === undefined && body.contract_date === undefined) return {};
  if (body.contract_number === null && body.contract_date === null) return { contract_number: null, contract_date: null };
  const number = contractNumber(body.contract_number);
  if (!number) return 'Укажите номер договора до 50 символов или б/н';
  const date = contractDate(body.contract_date);
  if (body.contract_date != null && body.contract_date !== '' && !date) return 'Проверьте дату договора';
  if (body.contract_confirmed !== true) return 'Подтвердите реквизиты договора';
  return { contract_number: number, contract_date: date };
}
