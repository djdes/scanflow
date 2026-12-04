import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const script = readFileSync('public/js/invoice-merge.js', 'utf8');
function fixture(differentNumbers = true) {
  const rows = [
    { id: 20, invoice_number: 'ВМ-2792', invoice_date: '2026-12-02', supplier_inn: '123', status: 'processed', total_sum: 23663.5 },
    { id: 10, invoice_number: differentNumbers ? 'ВМ-2786' : 'ВМ-2792', invoice_date: '2026-12-02', supplier_inn: '123', status: 'processed', total_sum: 23663.5 },
  ];
  const nodes: any = Object.fromEntries(['select', '[data-confirm]', '[data-number-confirm]', '[data-merge]', '.nom-choice-error', '.nom-choice-close', '[data-cancel]'].map(key => [key, { checked: false, disabled: key === '[data-merge]', value: '10', focus: vi.fn() }]));
  if (!differentNumbers) delete nodes['[data-number-confirm]'];
  const listeners: any = {};
  const dialog: any = { innerHTML: '', setAttribute: vi.fn(), showModal: vi.fn(), remove: vi.fn(),
    querySelector: (key: string) => nodes[key], querySelectorAll: () => Object.values(nodes).filter((node: any) => node !== nodes['.nom-choice-error']),
    addEventListener: (key: string, handler: any) => { listeners[key] = handler; }, close: vi.fn(() => listeners.close?.()),
  };
  const app = { apiJson: vi.fn(async (url: string, _options?: any): Promise<any> => ({ data: rows.find(row => url === `/invoices/${row.id}`) })),
    isXmlInvoice: (r: any) => r.ocr_engine === 'xml_upd', esc: (v: any) => String(v ?? ''), formatDate: String, formatMoney: String, notify: vi.fn(), navigate: vi.fn() };
  const invoices = { clearSelection: vi.fn() };
  const picker = runInNewContext(script + '\nInvoiceMerge;', { App: app, Invoices: invoices,
    document: { getElementById: () => null, createElement: () => dialog, body: { appendChild: vi.fn() } },
    window: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
  });
  return { picker, app, invoices, nodes, dialog, rows };
}

describe('merging the selected invoices', () => {
  it('requires both confirmations for differing numbers and sends the chosen target in one request', async () => {
    const f = fixture();
    await f.picker.openSelected([20, 10]);
    expect(f.dialog.innerHTML).toContain('ВМ-2792'); expect(f.dialog.innerHTML).toContain('ВМ-2786');
    const confirm = f.nodes['[data-confirm]'], number = f.nodes['[data-number-confirm]'], merge = f.nodes['[data-merge]'];
    expect(merge.disabled).toBe(true);
    confirm.checked = true; confirm.onchange(); expect(merge.disabled).toBe(true);
    number.checked = true; number.onchange(); expect(merge.disabled).toBe(false);
    f.nodes.select.value = '20'; f.nodes.select.onchange(); expect(merge.disabled).toBe(true);
    confirm.checked = true; number.checked = true; confirm.onchange();
    await merge.onclick();
    expect(f.app.apiJson).toHaveBeenLastCalledWith('/invoices/merge-selected', { method: 'POST', body: { ids: [20, 10], target_id: 20, confirm_different_numbers: true } });
    expect(f.invoices.clearSelection).toHaveBeenCalledOnce();
    expect(f.app.navigate).toHaveBeenCalledWith('#/invoices/20');
  });

  it('does not request a number override for matching numbers', async () => {
    const f = fixture(false); await f.picker.openSelected([20, 10]);
    f.nodes['[data-confirm]'].checked = true; f.nodes['[data-confirm]'].onchange();
    await f.nodes['[data-merge]'].onclick();
    expect(f.app.apiJson.mock.calls.at(-1)?.[1]?.body.confirm_different_numbers).toBe(false);
  });

  it('keeps the selection and dialog open on a rejected merge, then allows retry', async () => {
    const f = fixture(); await f.picker.openSelected([20, 10]);
    f.nodes['[data-confirm]'].checked = true; f.nodes['[data-number-confirm]'].checked = true; f.nodes['[data-confirm]'].onchange();
    f.app.apiJson.mockRejectedValueOnce(Error('Накладная изменилась'));
    await f.nodes['[data-merge]'].onclick();
    expect(f.nodes['.nom-choice-error'].textContent).toBe('Накладная изменилась');
    expect(f.dialog.close).not.toHaveBeenCalled(); expect(f.invoices.clearSelection).not.toHaveBeenCalled();
    expect(f.nodes['[data-merge]'].disabled).toBe(false);
  });

  it('blocks inconsistent dates between sources even if the primary date is absent', () => {
    const f = fixture();
    expect(f.picker.selectionInfo([{ ...f.rows[0], invoice_date: null }, f.rows[1], { ...f.rows[1], id: 30, invoice_date: '2026-12-03' }]).error).toContain('дата');
  });

  it.each([{ status: 'sent_to_1c' }, { approved_for_1c: 1 }, { ocr_engine: 'xml_upd' }, { paid_externally: 1 }, { sber_payment_status: 'created' }])('blocks an ineligible selected document %j', async patch => {
    const f = fixture(); Object.assign(f.rows[1], patch);
    await f.picker.openSelected([20, 10]);
    expect(f.app.notify).toHaveBeenCalledWith(expect.any(String), 'error');
    expect(f.dialog.showModal).not.toHaveBeenCalled();
  });

  it('offers the bulk action only when at least two invoices are selected', () => {
    const bar = { innerHTML: '', style: {}, setAttribute: vi.fn() };
    const invoices = runInNewContext(readFileSync('public/js/invoices.js', 'utf8') + '\nInvoices;', { document: { getElementById: (id: string) => id === 'invoices-bulk-bar' ? bar : { style: {} }, body: { classList: { toggle: vi.fn() } } } });
    invoices._selected = new Set([20]); invoices._renderBulkBar(); expect(bar.innerHTML).not.toContain('Invoices.bulkMerge');
    invoices._selected.add(10); invoices._renderBulkBar(); expect(bar.innerHTML).toContain('Invoices.bulkMerge');
  });
});
