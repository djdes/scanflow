import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const js = (name: string) => readFileSync(`public/js/${name}.js`, 'utf8');
const storage = { getItem: () => null };
const rows = (...ids: number[]) => ({ data: ids.map(id => ({ id, status: 'processed', invoice_number: 'Н-' + id })) });

function listFixture() {
  const payment = { innerHTML: '' };
  const row = { classList: { toggle: vi.fn() }, querySelector: () => payment };
  const attrs = new Set<string>();
  const tbody = {
    innerHTML: '',
    get childElementCount() { return this.innerHTML ? 1 : 0; },
    getClientRects: () => [1],
    querySelectorAll: () => [],
    querySelector: () => row,
    setAttribute: (key: string) => attrs.add(key),
    removeAttribute: (key: string) => attrs.delete(key),
    hasAttribute: (key: string) => attrs.has(key),
  };
  const elements: Record<string, unknown> = { 'invoices-tbody': tbody, 'invoices-pagination': {} };
  const document = { getElementById: (id: string) => elements[id], querySelectorAll: () => [], addEventListener: vi.fn() };
  const api = vi.fn();
  const menu = vi.fn();
  const { App, Invoices } = runInNewContext(
    [js('view-position'), js('session-view'), js('app'), js('invoices'), '({ App, Invoices });'].join('\n'),
    { document, window: {}, localStorage: storage, sessionStorage: storage, InvoiceCard: { openMenu: menu } },
  );
  Object.assign(App, { apiJson: api, notify: vi.fn() });
  Invoices.loadStats = vi.fn();
  Invoices.showList = vi.fn();
  return { App, Invoices, tbody, payment, row, menu, api };
}

describe('обновление накладных без перезагрузки экрана', () => {
  it('при переходе на вход не заменяет список сообщением об ошибке загрузки', async () => {
    const { Invoices: list, api, App, tbody } = listFixture();
    api.mockRejectedValueOnce(Object.assign(new Error('Вход устарел'), { status: 401 }));
    await list.loadTable();
    expect(tbody.innerHTML).not.toContain('Не удалось загрузить накладные');
    expect(tbody.hasAttribute('aria-busy')).toBe(false);
    expect(App.notify).not.toHaveBeenCalled();
  });

  it('после оплаты и прочтения меняет только строку и действия меню, сохраняя выбор', async () => {
    const { Invoices: list, api, tbody, payment, row, menu } = listFixture();
    api.mockResolvedValueOnce(rows(10, 11));
    await list.loadTable();
    list.toggleSelect(10, true);
    const original = tbody.innerHTML;
    await list._markPaidExternally(11, true);
    await list._markRead(11, true);
    expect(api.mock.calls.map(([url]) => url)).toEqual([
      '/invoices?limit=50&offset=0', '/invoices/11/paid-externally', '/invoices/11/read',
    ]);
    expect(payment.innerHTML).toContain('Оплачено');
    expect(row.classList.toggle).toHaveBeenCalledWith('unread', false);
    expect(list.showList).not.toHaveBeenCalled();
    expect(list.loadStats).toHaveBeenCalledTimes(3);
    expect(tbody.innerHTML).toBe(original);
    expect([...list._selected]).toEqual([10]);
    list.openRowMenu(11, { currentTarget: {}, stopPropagation() {}, preventDefault() {} });
    expect(menu.mock.calls[0][1].slice(0, 2).map((a: any) => a.label))
      .toEqual(['Пометить непрочитанной', 'Снять отметку «оплачено»']);
  });

  it('при ошибке оплаты не меняет ни строку, ни данные меню', async () => {
    const { Invoices: list, api, payment, App } = listFixture();
    api.mockResolvedValueOnce(rows(1)).mockRejectedValueOnce(new Error('Сеть недоступна'));
    await list.loadTable();
    await list._markPaidExternally(1, true);
    expect(payment.innerHTML).toBe('');
    expect(list._rowsById.get(1).paid_externally).toBeFalsy();
    expect(App.notify).toHaveBeenCalledWith(expect.stringContaining('Сеть недоступна'), 'error');
  });

  it('в неоплаченных оставляет строки до ответа и снимает выбор только с исчезнувших', async () => {
    const { Invoices: list, api, tbody } = listFixture();
    list.currentView = 'unpaid';
    list.search = 'ИНН';
    api.mockResolvedValueOnce(rows(2, 3));
    await list.loadTable();
    list.toggleSelect(2, true);
    list.toggleSelect(3, true);
    const original = tbody.innerHTML;
    let finish!: (value: unknown) => void;
    api.mockResolvedValueOnce({}).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const done = list._markPaidExternally(2, true);
    await vi.waitFor(() => expect(tbody.hasAttribute('aria-busy')).toBe(true));
    expect(tbody.innerHTML).toBe(original);
    expect(api.mock.calls[2][0]).toBe(api.mock.calls[0][0]);
    finish(rows(3, 4));
    await done;
    expect(tbody.hasAttribute('aria-busy')).toBe(false);
    expect([...list._selected]).toEqual([3]);
    expect(tbody.innerHTML).toContain('data-id="3" checked');
    expect(tbody.innerHTML).not.toContain('data-id="2"');
    list.search = '';
    api.mockResolvedValueOnce(rows(3));
    await list.loadTable();
    expect(list._selected.size).toBe(0);
  });

  it('возвращает последнюю существующую страницу, если на текущей строк больше нет', async () => {
    const { Invoices: list, api } = listFixture();
    list.offset = 100;
    api.mockResolvedValueOnce({ data: [], total: 99 }).mockResolvedValueOnce({ ...rows(51), total: 99 });
    await list.loadTable();
    expect(list.offset).toBe(50);
    expect(api).toHaveBeenLastCalledWith('/invoices?limit=50&offset=50');
    expect(list._rowsById.has(51)).toBe(true);
  });

  it('игнорирует старый ответ, пришедший после оплаты, и сохраняет строки при обрыве связи', async () => {
    const { Invoices: list, api, tbody } = listFixture();
    let finish!: (value: unknown) => void;
    api.mockResolvedValueOnce(rows(1)).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await list.loadTable();
    const old = list.loadTable();
    api.mockResolvedValueOnce({}).mockResolvedValueOnce({ data: [{ id: 1, paid_externally: 1 }] });
    await list._markPaidExternally(1, true);
    finish(rows(1));
    await old;
    expect(tbody.innerHTML).toContain('Оплачено');
    const original = tbody.innerHTML;
    api.mockRejectedValueOnce(new Error('offline'));
    await list.loadTable();
    expect(tbody.innerHTML).toBe(original);
  });
});

it('при исчезновении первой видимой строки удерживает соседнюю и горизонтальную прокрутку', () => {
  const window = { scrollY: 2100, innerHeight: 750, scrollBy: vi.fn() };
  const position = runInNewContext(js('view-position') + '\nViewPosition;', { window, CSS: { escape: String } });
  const row = (id: string, top: number) => ({ getAttribute: () => id, getBoundingClientRect: () => ({ top, bottom: top + 55 }) });
  let table = { scrollLeft: 130, scrollTop: 0 };
  const root = {
    getClientRects: () => [1],
    querySelectorAll: (s: string) => s.startsWith('.') ? [table] : [row('a', -16), row('b', 39)],
    querySelector: (s: string) => s.includes('"b"') ? row('b', -16) : null,
  };
  const restore = position.capture(root);
  table = { scrollLeft: 0, scrollTop: 0 };
  restore();
  expect(window.scrollBy).toHaveBeenCalledWith(0, -55);
  expect(table.scrollLeft).toBe(130);
});

it('мобильное автообновление сохраняет страницы, открытые кнопкой «Показать ещё»', async () => {
  const elements = new Map<string, object>();
  const document = { getElementById(id: string) {
    if (!elements.has(id)) elements.set(id, { getClientRects: () => [] });
    return elements.get(id);
  } };
  const { App, Mobile } = runInNewContext(
    [js('view-position'), js('session-view'), js('mobile-core'), js('mobile'), '({ App, Mobile });'].join('\n'),
    { window: {}, localStorage: storage, document },
  );
  const data = rows(...Array.from({ length: 40 }, (_, i) => i + 1));
  Mobile.screen = 'list';
  Mobile.list.items = data.data;
  Mobile.cardHtml = (inv: any) => String(inv.id);
  App.apiJson = vi.fn().mockResolvedValueOnce({ ...data, total: 60 }).mockResolvedValueOnce({ data: {} });
  await Mobile.loadList(true);
  expect(App.apiJson).toHaveBeenCalledWith('/invoices?limit=40&offset=0');
  expect(Mobile.list.items).toHaveLength(40);
  expect(Mobile.$('m-list').innerHTML).toContain('3940');
});

it('поздний ответ Сбера не заменяет свежую отметку об оплате в той же карточке', async () => {
  let finish!: (value: unknown) => void;
  const invoice = { id: 8, paid_externally: 0 };
  const InvoiceCard = { inv: invoice };
  const wrap = { innerHTML: '', style: {} };
  const App = {
    api: vi.fn(async () => ({ json: async () => ({ payment: null }) })),
    apiJson: vi.fn(() => new Promise(resolve => { finish = resolve; })),
  };
  const Sber = runInNewContext(js('sber') + '\nSber;', {
    window: {}, App, Invoices: { _currentInvoiceId: 8 }, InvoiceCard, document: { getElementById: () => wrap },
  });
  Sber.state.status = { connected: true, payer_complete: true };
  const pending = Sber.renderInvoiceSection(invoice);
  await vi.waitFor(() => expect(App.apiJson).toHaveBeenCalledWith('/invoices/8/sber-preview'));
  InvoiceCard.inv = { ...invoice, paid_externally: 1 };
  await Sber.renderInvoiceSection(InvoiceCard.inv);
  finish({ data: { amount: 100 } });
  await pending;
  expect(wrap.innerHTML).toContain('Оплачено вне сервиса');
  expect(Sber.state.preview).toBeUndefined();
});
