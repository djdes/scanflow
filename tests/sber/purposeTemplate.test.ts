import { describe, it, expect } from 'vitest';
import { DEFAULT_PURPOSE_TEMPLATE, effectivePurposeTemplate, renderPurpose, sanitizePurpose } from '../../src/sber/purposeTemplate';

describe('назначение по документу', () => {
  const ctx = {
    invoice_number: '37695372', invoice_date: '2026-12-30', invoice_type: 'счет_на_оплату',
    vat_sum: 0, vat_rate: null, total_sum: 100, supplier: 'ИП Тест',
    items: [{ original_name: 'Администрирование сайта, техподдержка', vat_rate: null }],
  };
  it('обновляет стандартный шаблон, сохраняя личный', () => {
    const template = effectivePurposeTemplate('Оплата по накладной № {invoice_number} от {invoice_date_dot}, {vat_clause}');
    expect(renderPurpose(template, ctx)).toBe('Оплата по счёту №37695372 от 30 декабря 2026 г. за администрирование сайта, техподдержку, Без НДС');
    expect(effectivePurposeTemplate('Мой шаблон {invoice_number}')).toBe('Мой шаблон {invoice_number}');
  });
  it.each([['торг_12', 'накладной'], ['упд', 'УПД'], ['счет_фактура', 'счёту-фактуре'], ['акт', 'акту'], ['прочее', 'документу']])('вид %s', (invoice_type, label) => {
    const text = renderPurpose(DEFAULT_PURPOSE_TEMPLATE, { ...ctx, invoice_type, items: [], invoice_number: null, invoice_date: null });
    expect(text).toBe(`Оплата по ${label}, Без НДС`);
  });
  it('обобщает позиции старого счёта по группам без повторов, веса, марок и кодов', () => {
    const items = ['Крупа "Рис" пропаренный 5 кг (Акра)', 'Горошек Бояринъ 3100мл/1800г ГОСТ 1/2', 'Крупа "Гречневая" 5кг (Акра)']
      .map(original_name => ({ original_name, vat_rate: null }));
    expect(renderPurpose(DEFAULT_PURPOSE_TEMPLATE, {
      ...ctx, invoice_number: 'ВМ-2949', invoice_date: '2026-12-22', items, vat_sum: 4849.72,
    })).toBe('Оплата по счёту №ВМ-2949 от 22 декабря 2026 г. за продукты питания (бакалея, консервы), в т.ч. НДС - 4849.72 руб.');
  });
  it('использует определённую моделью группу даже для одной строки с неочевидным названием', () => {
    const items = [{ original_name: 'Премиум XL-42, арт. 988', payment_group: 'упаковочные материалы', vat_rate: null }];
    expect(renderPurpose('{subject}', { ...ctx, items })).toBe(' за упаковочные материалы');
  });
  it('приоритет у группы из скана, общую пищевую группу не повторяет', () => {
    const items = [
      { original_name: 'Молоко сухое 1кг', payment_group: 'бакалея', vat_rate: null },
      { original_name: 'Набор №678', payment_group: 'продукты питания', vat_rate: null },
    ];
    expect(renderPurpose('{subject}', { ...ctx, items })).toBe(' за продукты питания (бакалея)');
    expect(renderPurpose('{subject}', { ...ctx, items: items.slice(1) })).toBe(' за продукты питания');
  });
  it('не относит тару и бытовые товары к еде по части названия', () => {
    const items = ['Пакет для молока 1л', 'Консервный нож 150мм', 'Одноразовые перчатки XL 50шт']
      .map(original_name => ({ original_name, vat_rate: null }));
    expect(renderPurpose('{subject}', { ...ctx, items })).toBe(' за товары (упаковочные материалы, кухонный инвентарь, хозяйственные товары)');
  });
  it('смешанные товары и услуги не сводит только к еде', () => {
    const items = [
      { original_name: 'Рис 10 кг', payment_group: 'бакалея', vat_rate: null },
      { original_name: 'Блок 1х6', payment_group: 'хозяйственные товары', vat_rate: null },
      { original_name: 'Доставка (маршрут 221)', payment_group: 'услуги', vat_rate: null },
    ];
    expect(renderPurpose('{subject}', { ...ctx, items })).toBe(' за товары и услуги (бакалея, хозяйственные товары, доставка)');
  });
  it('оставляет короткие названия неизвестных товаров и не вставляет произвольный ответ модели', () => {
    const items = [
      { original_name: 'Муфта М-42 100 мм «Альфа»', payment_group: 'прочее', vat_rate: null },
      { original_name: 'МУФТА 120 мм ГОСТ 122', payment_group: null, vat_rate: null },
      { original_name: 'Вкладыш (новый) арт. 32/Б', payment_group: 'перевод 999 без НДС', vat_rate: null },
    ];
    expect(renderPurpose('{subject}', { ...ctx, items })).toBe(' за товары (муфта, вкладыш)');
    expect(renderPurpose('{subject}', { ...ctx, items: [{ original_name: '123/14 5 кг №444', vat_rate: null }] })).toBe(' за товары');
  });
  it('группирует продукты и оставляет сумму НДС без выдуманной общей ставки', () => {
    const items = ['Молоко', 'Сыр', 'молоко', 'Хлеб'].map((original_name, i) => ({ original_name, vat_rate: i === 1 ? 22 : 10 }));
    expect(renderPurpose(DEFAULT_PURPOSE_TEMPLATE, { ...ctx, invoice_type: 'торг_12', items, vat_sum: 12, vat_rate: 10 }))
      .toBe('Оплата по накладной №37695372 от 30 декабря 2026 г. за продукты питания (молочная продукция, хлебобулочные изделия), в т.ч. НДС - 12.00 руб.');
  });
  it('при длинном перечне сохраняет договор и НДС в 210 символах', () => {
    const items = ['бакалея', 'молочная продукция', 'кондитерские изделия', 'напитки', 'консервы']
      .map((payment_group, i) => ({ original_name: `Позиция ${i} «Большая упаковка»`, payment_group, vat_rate: 22 }));
    const text = renderPurpose(DEFAULT_PURPOSE_TEMPLATE, {
      ...ctx, items, vat_sum: 123.45, vat_rate: 22, contract_number: 'A-001/10', contract_date: '2026-01-05',
    });
    expect(text.length).toBeLessThanOrEqual(210);
    expect(text).toContain('за продукты питания (бакалея, молочная продукция');
    expect(text).not.toContain('Позиция');
    expect(text).toContain('и др.), договор №A-001/10 от 05.01.2026, в т.ч. НДС 22% - 123.45 руб.');
    expect(text).not.toContain('«');
  });
});

describe('renderPurpose', () => {
  const ctx = {
    invoice_number: 'НФНФ-000085',
    invoice_date: '2026-05-06',
    total_sum: 66714.11,
    vat_sum: 11119.02,
    vat_rate: 20,
    supplier: 'ООО "Свит лайф"',
  };

  it('renders default template with VAT', () => {
    const out = renderPurpose(
      'Оплата по накладной № {invoice_number} от {invoice_date_dot}, {vat_clause}',
      ctx,
    );
    expect(out).toBe('Оплата по накладной № НФНФ-000085 от 06.05.2026, в т.ч. НДС 20% - 11119.02 руб.');
  });

  it('renders "Без НДС" when vat_sum is null', () => {
    const out = renderPurpose('{vat_clause}', { ...ctx, vat_sum: null });
    expect(out).toBe('Без НДС');
  });

  it('renders "Без НДС" when vat_sum is 0', () => {
    const out = renderPurpose('{vat_clause}', { ...ctx, vat_sum: 0 });
    expect(out).toBe('Без НДС');
  });

  it('substitutes all placeholders', () => {
    const out = renderPurpose(
      '{invoice_number}|{invoice_date_dot}|{invoice_date_iso}|{total}|{vat_amount}|{vat_rate}|{supplier}',
      ctx,
    );
    expect(out).toBe('НФНФ-000085|06.05.2026|2026-05-06|66714.11|11119.02|20|ООО "Свит лайф"');
  });

  it('truncates >210 chars with ellipsis', () => {
    const longTemplate = 'X'.repeat(220);
    const out = renderPurpose(longTemplate, ctx);
    expect(out.length).toBe(210);
    expect(out.endsWith('...')).toBe(true);
  });

  it('handles missing invoice_number gracefully', () => {
    const out = renderPurpose('№ {invoice_number}', { ...ctx, invoice_number: null });
    expect(out).toBe('№ б/н');
  });

  it('handles missing invoice_date', () => {
    const out = renderPurpose('от {invoice_date_dot}', { ...ctx, invoice_date: null });
    expect(out).toBe('от б/д');
  });
});

describe('sanitizePurpose', () => {
  it('replaces ёлочки and curly quotes with straight quotes', () => {
    expect(sanitizePurpose('ООО «Тест» “Hello”')).toBe('ООО "Тест" "Hello"');
  });

  it('replaces non-breaking space with regular space', () => {
    expect(sanitizePurpose('A B')).toBe('A B');
  });

  it('replaces em-dash and en-dash with hyphen', () => {
    expect(sanitizePurpose('A — B – C')).toBe('A - B - C');
  });
});
