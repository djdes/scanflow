import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import invoices from '../../src/api/routes/invoices';
import { ATTR_COLUMNS, invoiceRepo, type Invoice } from '../../src/database/repositories/invoiceRepo';
import { supplierRepo, type Supplier } from '../../src/database/repositories/supplierRepo';
import { automationRepo } from '../../src/database/repositories/automationRepo';
import { sberPaymentRepo } from '../../src/database/repositories/sberPaymentRepo';
import { sberTokenRepo } from '../../src/database/repositories/sberTokenRepo';
import { getValidAccessToken } from '../../src/sber/oauth';
import { sberFetch } from '../../src/sber/sberClient';
import { closeTestDb, resetDb } from '../helpers/db';

vi.mock('../../src/services/supplierMatch', () => ({ findSuppliersByName: async () => [] }));
vi.mock('../../src/sber/oauth', () => ({
  getValidAccessToken: vi.fn(async () => 'test'),
  withSberToken: (_id: number, send: (token: string) => Promise<unknown>) => send('test'),
}));
vi.mock('../../src/sber/sberClient', () => ({
  sberFetch: vi.fn(async () => ({ ok: true, json: () => ({ number: '1' }) })),
}));
vi.mock('../../src/integration/integrationLog', () => ({ logIntegrationEvent: vi.fn() }));

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.user = { id: 7 } as never; next(); });
app.use('/invoices', invoices);

const bank = 'КИРОВСКОЕ ОТДЕЛЕНИЕ N8612 ПАО СБЕРБАНК';
async function confirmation(patch: Partial<Invoice> = {}, card: Partial<Supplier> | null = null) {
  vi.spyOn(invoiceRepo, 'getById').mockResolvedValue({
    ...Object.fromEntries(Object.values(ATTR_COLUMNS).map(k => [k, 1])),
    id: 1, owner_user_id: 7, file_name: 'bill.jpg', total_sum: 100, supplier: 'ИП Тест',
    supplier_inn: '7724357632', supplier_bik: '043304609', supplier_bank_name: bank, ...patch,
  } as Invoice);
  vi.spyOn(supplierRepo, 'findByInn').mockResolvedValue(card as Supplier | null);
  const res = await request(app).post('/invoices/1/send-sber').send({}).expect(409);
  expect(res.body.needs_supplier_confirmation).toBe(true);
  return res.body.prefilled;
}

describe('Отправка в Сбер — реквизиты до подтверждения поставщика', () => {
  beforeEach(() => {
    vi.spyOn(automationRepo, 'get').mockResolvedValue({ payment_approval_threshold: null } as never);
    vi.spyOn(sberPaymentRepo, 'findByInvoiceId').mockResolvedValue(null);
    vi.spyOn(sberTokenRepo, 'get').mockResolvedValue({
      org_name: 'Покупатель', account_number: '1', payer_inn: '1', payer_bank_bic: '044525225', payer_bank_corr_account: '1',
    } as never);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('для нового поставщика берёт из счёта полное название отделения вместе с БИК', async () => {
    expect(await confirmation()).toMatchObject({ name: 'ИП Тест', bank_name: bank, bank_bic: '043304609' });
  });

  it('сохраняет название из карточки', async () => {
    expect((await confirmation({}, { bank_bic: '043304609', bank_name: 'Банк из карточки' })).bank_name).toBe('Банк из карточки');
  });

  it('дополняет пустое название в форме только для того же БИК', async () => {
    expect((await confirmation({}, { bank_bic: '043304609', bank_name: null })).bank_name).toBe(bank);
    expect((await confirmation({}, { bank_bic: '044525225', bank_name: null })).bank_name).toBeNull();
  });

  it('не выдумывает название при отсутствии данных', async () => {
    expect((await confirmation({ supplier_bank_name: null })).bank_name).toBeNull();
  });

  it('в старом тексте счёта берёт строку перед БИК продавца, пропуская банк покупателя', async () => {
    const raw_text = `Покупатель\nБанк покупателя: АО Другой Банк\nБИК 044525225\nПродавец\n${bank}\nБИК 043304609\nКорр. счёт`;
    expect((await confirmation({ supplier_bank_name: null, raw_text })).bank_name).toBe(bank);
    expect((await confirmation({ supplier_bank_name: null, raw_text, supplier_bik: '044525225' })).bank_name).toBeNull();
  });
});

describe.runIf((process.env.DB_NAME || '').includes('test'))('Счёт → подтверждение → справочник', () => {
  afterAll(closeTestDb);

  beforeEach(async () => {
    vi.clearAllMocks();
    const db = await resetDb();
    await db.query("INSERT INTO users (id, username, password_hash, api_key, role, notify_events) VALUES (7, 'test', 'x', 'k', 'user', '[]')");
    await sberTokenRepo.upsert({
      access_token: 'test', refresh_token: 'test', expires_at: '2030-01-01 00:00:00',
      org_name: 'Покупатель', account_number: '0'.repeat(20), payer_inn: '1', payer_bank_bic: '044525225', payer_bank_corr_account: '1'.repeat(20),
    }, 7);
  }, 90_000);

  it('отправляет в банк те же группы из скана, что в предпросмотре, сохраняя исходные строки', async () => {
    await supplierRepo.create({ name: 'ИП Тест', inn: '7724357632', bank_bic: '043304609', verified: 1 }, 7);
    const inv = await invoiceRepo.create({
      file_name: 'food.jpg', file_path: '/food.jpg', owner_user_id: 7, supplier_inn: '7724357632',
      supplier: 'ИП Тест', total_sum: 300, invoice_type: 'счет_на_оплату', invoice_number: 'Т-1', invoice_date: '2026-12-22',
    });
    const lines = [
      { original_name: 'Золотистый 5кг (Акра)', payment_group: 'бакалея' },
      { original_name: 'Зелёный 3100мл/1800г ГОСТ 1/2', payment_group: 'консервы' },
      { original_name: 'Ядрица 5кг', payment_group: 'бакалея' },
    ];
    for (const line of lines) await invoiceRepo.addItem({ invoice_id: inv.id, ...line, total: 100 });
    await invoiceRepo.setAllAttrsChecked(inv.id, true);
    const url = '/invoices/' + inv.id;
    const preview = (await request(app).get(url + '/sber-preview').expect(200)).body.data.purpose;
    expect(preview).toBe('Оплата по счёту №Т-1 от 22 декабря 2026 г. за продукты питания (бакалея, консервы), Без НДС');
    await request(app).post(url + '/send-sber').send({ expected_purpose: preview }).expect(200);
    expect(sberFetch).toHaveBeenCalledOnce();
    expect(JSON.parse(vi.mocked(sberFetch).mock.calls[0][1]!.body!).purpose).toBe(preview);
    expect(await invoiceRepo.getItems(inv.id)).toMatchObject(lines);
  });

  it('сохраняет банк в карточке и сбрасывает старое название при смене БИК на счёте', async () => {
    const inv = await invoiceRepo.create({
      file_name: 'test.jpg', file_path: '/test.jpg', owner_user_id: 7, supplier_inn: '7724357632',
      supplier: 'ИП Тест', total_sum: 100, supplier_bik: '043304609', supplier_bank_name: bank,
      invoice_type: 'счет_на_оплату', invoice_number: '123', invoice_date: '2026-12-30',
    });
    expect(inv.supplier_bank_name).toBe(bank);
    await invoiceRepo.setAllAttrsChecked(inv.id, true);
    await invoiceRepo.addItem({ invoice_id: inv.id, original_name: 'Техподдержка', payment_group: 'услуги', total: 100 });
    const url = `/invoices/${inv.id}/send-sber`;
    const preview = async () => (await request(app).get(`/invoices/${inv.id}/sber-preview`).expect(200)).body.data.purpose;
    const original = await preview();
    expect(original).toBe('Оплата по счёту №123 от 30 декабря 2026 г. за техподдержку, Без НДС');
    const { body } = await request(app).post(url).send({}).expect(409);
    expect(body.prefilled.bank_name).toBe(bank);
    const details = { ...body.prefilled, contract_number: '№42/А', contract_date: '2026-02-01' };
    await request(app).post(url).send({ supplier_overrides: details }).expect(400);
    expect(await supplierRepo.findByInn('7724357632', 7)).toBeNull();
    const changed = await request(app).post(url).send({
      supplier_overrides: { ...details, contract_confirmed: true }, expected_purpose: original,
    }).expect(409);
    expect(changed.body.code).toBe('purpose_changed');
    expect(changed.body.purpose).toBe('Оплата по счёту №123 от 30 декабря 2026 г. за техподдержку, договор №42/А от 01.02.2026, Без НДС');
    expect(await preview()).toBe(changed.body.purpose);
    expect(getValidAccessToken).not.toHaveBeenCalled();
    // Проверяем JSON для банка и сохранённый черновик. Сетевой клиент заменён выше.
    expect(sberFetch).not.toHaveBeenCalled();
    await request(app).post(url).send({ expected_purpose: changed.body.purpose }).expect(200);
    expect(sberFetch).toHaveBeenCalledOnce();
    const sent = JSON.parse(vi.mocked(sberFetch).mock.calls[0][1]!.body!);
    expect(sent.purpose).toBe(changed.body.purpose);
    expect((await sberPaymentRepo.findByInvoiceId(inv.id))?.payment_purpose).toBe(sent.purpose);
    expect((await supplierRepo.findByInn('7724357632', 7))?.bank_name).toBe(bank);

    await invoiceRepo.updateInvoiceData(inv.id, { supplier_bik: '044525225' });
    expect((await invoiceRepo.getById(inv.id))?.supplier_bank_name).toBeNull();
    await invoiceRepo.updateInvoiceData(inv.id, { supplier_bank_name: 'ПАО Сбербанк' });
    expect((await invoiceRepo.getById(inv.id))?.supplier_bank_name).toBe('ПАО Сбербанк');
  }, 90_000);
});
