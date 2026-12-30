import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { resetDb, closeTestDb } from '../helpers/db';
import { getDb } from '../../src/database/db';
import { invoiceRepo } from '../../src/database/repositories/invoiceRepo';

vi.mock('../../src/watcher/fileWatcher', () => ({ FileWatcher: class {} }));
vi.mock('../../src/mapping/nomenclatureMapper', () => ({ NomenclatureMapper: class {} }));

import { createServer } from '../../src/api/server';
import { FileWatcher } from '../../src/watcher/fileWatcher';
import { NomenclatureMapper } from '../../src/mapping/nomenclatureMapper';

let app: express.Express;
beforeAll(() => {
  app = createServer(new FileWatcher() as never, new NomenclatureMapper() as never);
});

async function setupUser(): Promise<string> {
  await getDb().prepare(
    `INSERT INTO users (id, username, password_hash, api_key, role, notify_events) VALUES (1, 'admin', 'x', 'k', 'admin', '[]')`
  ).run();
  return 'k';
}

async function createInvoiceWithItems(
  opts: { file: string; supplier: string; number: string | null; total: number; items: Array<{ total: number; row_no: number }> },
): Promise<number> {
  const r = await getDb().prepare(
    `INSERT INTO invoices (file_name, file_path, status, supplier, invoice_number, invoice_date, total_sum, owner_user_id)
     VALUES (?, ?, 'processed', ?, ?, '2026-05-26', ?, 1)`
  ).run(opts.file, `/t/${opts.file}`, opts.supplier, opts.number, opts.total);
  const id = Number(r.lastInsertRowid);
  for (const it of opts.items) {
    await getDb().prepare(
      `INSERT INTO invoice_items (invoice_id, original_name, quantity, unit, price, total, mapping_confidence, row_no)
       VALUES (?, 'Товар', 1, 'шт', ?, ?, 0, ?)`
    ).run(id, it.total, it.total, it.row_no);
  }
  return id;
}

async function getInvoice(id: number) {
  return getDb().prepare('SELECT * FROM invoices WHERE id = ?').get<{ status: string; total_sum: number | null; items_total_mismatch: number; file_name: string }>(id);
}
async function itemCount(id: number): Promise<number> {
  const r = await getDb().prepare('SELECT COUNT(*) c FROM invoice_items WHERE invoice_id = ?').get<{ c: number }>(id);
  return Number(r?.c ?? 0);
}

describe.runIf((process.env.DB_NAME || '').includes('test'))('POST /api/invoices/:id/merge-into/:targetId', () => {
  beforeEach(async () => { await resetDb(); });
  afterAll(async () => { await closeTestDb(); });

  it('folds the source page into the target: moves items, carries the photo, sets grand total, deletes source', async () => {
    const key = await setupUser();
    // target = page 1 (rows 1-10, items sum 40603)
    const target = await createInvoiceWithItems({
      file: 'p1.jpg', supplier: 'АО "ОПТИКОМ"', number: '1/236534', total: 40603,
      items: Array.from({ length: 10 }, (_, i) => ({ total: 4060.3, row_no: i + 1 })),
    });
    // source = page 2 (row 11, one item 2359.28, total_sum is the grand 42962.28)
    const source = await createInvoiceWithItems({
      file: 'p2.jpg', supplier: 'АО "ОПТТОРГ"', number: null, total: 42962.28,
      items: [{ total: 2359.28, row_no: 11 }],
    });

    const res = await request(app)
      .post(`/api/invoices/${source}/merge-into/${target}`)
      .set('X-API-Key', key);

    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(target);

    expect(await getInvoice(source)).toBeUndefined();        // source folded away
    expect(await itemCount(target)).toBe(11);                // 10 + 1
    const t = await getInvoice(target);
    expect(t?.total_sum).toBe(42962.28);                     // grand = max(totals)
    expect(t?.items_total_mismatch).toBe(0);                 // 40603 + 2359.28 == 42962.28
    expect(t?.file_name).toContain('p2.jpg');               // source photo carried over
  });

  it('returns 404 when source or target does not exist', async () => {
    const key = await setupUser();
    const target = await createInvoiceWithItems({ file: 'p1.jpg', supplier: 'X', number: 'N', total: 100, items: [{ total: 100, row_no: 1 }] });
    const res = await request(app).post(`/api/invoices/999999/merge-into/${target}`).set('X-API-Key', key);
    expect(res.status).toBe(404);
  });

  it('keeps the numbered page as the main document and preserves both pages even when the continuation has no number', async () => {
    const key = await setupUser();
    const target = await createInvoiceWithItems({ file: 'opticom1.jpg', supplier: 'ОПТИКОМ', number: '1/567558', total: 19898.24, items: [{ total: 19898.24, row_no: 1 }] });
    const source = await createInvoiceWithItems({ file: 'opticom2.jpg', supplier: 'ОПТИКОМ', number: null, total: 20282.24, items: [{ total: 384, row_no: 2 }] });
    await getDb().prepare('UPDATE invoices SET raw_text = ? WHERE id = ?').run('page-one', target);
    await getDb().prepare('UPDATE invoices SET raw_text = ? WHERE id = ?').run('page-two', source);
    await invoiceRepo.updateInvoiceData(target, { supplier_bik: '043304609' });
    await invoiceRepo.updateInvoiceData(source, { supplier_bik: '043304609', supplier_bank_name: 'ПАО СБЕРБАНК' });
    const response = await request(app).post(`/api/invoices/${source}/merge-into/${target}`).set('X-API-Key', key);
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ id: target, invoice_number: '1/567558', total_sum: 20282.24 });
    expect(response.body.data.supplier_bank_name).toBe('ПАО СБЕРБАНК');
    expect(response.body.data.items).toHaveLength(2);
    expect(response.body.data.raw_text).toContain('page-one'); expect(response.body.data.raw_text).toContain('page-two');
    expect(await invoiceRepo.resolveMergeTarget(source)).toBe(target);
    expect((await request(app).post(`/api/invoices/${source}/merge-into/${target}`).set('X-API-Key', key)).status).toBe(404);
    expect(await itemCount(target)).toBe(2);
  });

  it('rolls back the entire merge if recalculation fails', async () => {
    const key = await setupUser();
    const target = await createInvoiceWithItems({ file: 'p1.jpg', supplier: 'X', number: 'N', total: 100, items: [{ total: 100, row_no: 1 }] });
    const source = await createInvoiceWithItems({ file: 'p2.jpg', supplier: 'X', number: null, total: 120, items: [{ total: 20, row_no: 2 }] });
    const fail = vi.spyOn(invoiceRepo, 'recalculateTotal').mockRejectedValueOnce(Error('database interrupted'));
    try {
      const response = await request(app).post(`/api/invoices/${source}/merge-into/${target}`).set('X-API-Key', key);
      expect(response.status).toBe(500);
      expect(await itemCount(source)).toBe(1); expect(await itemCount(target)).toBe(1);
      expect((await getInvoice(target))?.file_name).toBe('p1.jpg');
      expect(await getInvoice(source)).toBeDefined(); expect(await invoiceRepo.resolveMergeTarget(source)).toBeNull();
    } finally { fail.mockRestore(); }
  });

  it.each(['payment', 'paid', 'queue', 'number'])('does not merge pages with %s conflicts', async (conflict) => {
    const key = await setupUser();
    const target = await createInvoiceWithItems({ file: 'p1.jpg', supplier: 'X', number: 'N', total: 100, items: [{ total: 100, row_no: 1 }] });
    const source = await createInvoiceWithItems({ file: 'p2.jpg', supplier: 'X', number: conflict === 'number' ? 'OTHER' : null, total: 120, items: [{ total: 20, row_no: 2 }] });
    if (conflict === 'paid') await getDb().prepare('UPDATE invoices SET paid_externally = 1 WHERE id = ?').run(source);
    if (conflict === 'payment') await getDb().prepare("INSERT INTO sber_payments (invoice_id, external_id, status, payment_purpose, amount, payer_account, payee_inn) VALUES (?, 'fixture-merge', 'created', 'Оплата', 120, '40702810000000000000', '1234567890')").run(source);
    if (conflict === 'queue') await getDb().prepare("INSERT INTO recognition_jobs (owner_user_id, file_name, file_path, file_hash, original_name, invoice_id) VALUES (1, 'p2.jpg', '/t/p2.jpg', ?, 'p2.jpg', ?)").run('a'.repeat(64), source);
    const response = await request(app).post(`/api/invoices/${source}/merge-into/${target}`).set('X-API-Key', key);
    expect(response.status).toBe(409); expect(await itemCount(source)).toBe(1); expect(await itemCount(target)).toBe(1);
  });

  it('rejects merging an invoice into itself with 400', async () => {
    const key = await setupUser();
    const id = await createInvoiceWithItems({ file: 'p1.jpg', supplier: 'X', number: 'N', total: 100, items: [{ total: 100, row_no: 1 }] });
    const res = await request(app).post(`/api/invoices/${id}/merge-into/${id}`).set('X-API-Key', key);
    expect(res.status).toBe(400);
  });

  it('merges selected pages with different OCR numbers only after explicit confirmation and preserves related data', async () => {
    const key = await setupUser();
    const target = await createInvoiceWithItems({ file: 'main.jpg', supplier: 'Supplier', number: 'ВМ-2792', total: 100, items: [{ total: 60, row_no: 1 }] });
    const source = await createInvoiceWithItems({ file: 'tail.jpg', supplier: 'Supplier', number: 'ВМ-2786', total: 100, items: [{ total: 40, row_no: 2 }] });
    await getDb().prepare('UPDATE invoices SET attr_checked_number = 1, attr_checked_total = 1, pages_confirmed = 1 WHERE id = ?').run(target);
    await getDb().prepare("INSERT INTO invoice_comments (invoice_id, owner_user_id, body) VALUES (?, 1, 'keep note')").run(source);
    await getDb().prepare("INSERT INTO edit_log (invoice_id, owner_user_id, entity, field, new_value) VALUES (?, 1, 'invoice', 'invoice_number', 'old correction')").run(source);
    await getDb().prepare("INSERT INTO invoice_snapshots (invoice_id, kind, invoice_number) VALUES (?, 'baseline', 'ВМ-2786')").run(source);
    const body = { ids: [source, target], target_id: target };
    expect((await request(app).post('/api/invoices/merge-selected').set('X-API-Key', key).send(body)).status).toBe(409);
    expect(await itemCount(source)).toBe(1);
    const response = await request(app).post('/api/invoices/merge-selected').set('X-API-Key', key).send({ ...body, confirm_different_numbers: true });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ id: target, invoice_number: 'ВМ-2792', total_sum: 100, pages_confirmed: 0, attr_checked_number: 0, attr_checked_total: 0 });
    expect(response.body.data.items).toHaveLength(2);
    expect(response.body.data.file_name).toBe('main.jpg,tail.jpg');
    expect(await getInvoice(source)).toBeUndefined();
    expect(await invoiceRepo.resolveMergeTarget(source)).toBe(target);
    expect(await getDb().prepare('SELECT body FROM invoice_comments WHERE invoice_id = ?').get(target)).toMatchObject({ body: 'keep note' });
    expect(await getDb().prepare("SELECT invoice_number FROM invoice_snapshots WHERE invoice_id = ? AND kind = 'merge_baseline'").get(target)).toMatchObject({ invoice_number: 'ВМ-2786' });
    const edits = await getDb().prepare('SELECT field FROM edit_log WHERE invoice_id = ?').all<{ field: string }>(target);
    expect(edits.map(e => e.field)).toEqual(expect.arrayContaining(['invoice_number', 'merge_selected']));
  });

  it('does not double the stated grand total even when the combined item sum differs', async () => {
    const key = await setupUser();
    const target = await createInvoiceWithItems({ file: 'a.jpg', supplier: 'X', number: 'N', total: 100, items: [{ total: 70, row_no: 1 }] });
    const source = await createInvoiceWithItems({ file: 'b.jpg', supplier: 'X', number: 'N', total: 100, items: [{ total: 60, row_no: 2 }] });
    const response = await request(app).post('/api/invoices/merge-selected').set('X-API-Key', key).send({ ids: [target, source], target_id: target });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ total_sum: 100, items_total_mismatch: 1 });
  });

  it.each(['invoice_date', 'supplier_inn', 'foreign', 'approved', 'xml', 'paid', 'queue', 'approval'])('validates every selected page before modifying anything: %s', async conflict => {
    const key = await setupUser();
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await createInvoiceWithItems({ file: `p${i}.jpg`, supplier: 'X', number: 'N', total: 100, items: [{ total: 30, row_no: i + 1 }] }));
    if (conflict === 'invoice_date') {
      await getDb().prepare('UPDATE invoices SET invoice_date = NULL WHERE id = ?').run(ids[0]);
      await getDb().prepare("UPDATE invoices SET invoice_date = '2026-05-27' WHERE id = ?").run(ids[2]);
    } else if (conflict === 'supplier_inn') {
      await getDb().prepare("UPDATE invoices SET supplier_inn = '123' WHERE id = ?").run(ids[1]);
      await getDb().prepare("UPDATE invoices SET supplier_inn = '456' WHERE id = ?").run(ids[2]);
    } else if (conflict === 'foreign') await getDb().prepare('UPDATE invoices SET owner_user_id = 9 WHERE id = ?').run(ids[2]);
    else if (conflict === 'approved') await getDb().prepare('UPDATE invoices SET approved_for_1c = 1 WHERE id = ?').run(ids[2]);
    else if (conflict === 'xml') await getDb().prepare("UPDATE invoices SET ocr_engine = 'xml_upd' WHERE id = ?").run(ids[2]);
    else if (conflict === 'paid') await getDb().prepare('UPDATE invoices SET paid_externally = 1 WHERE id = ?').run(ids[2]);
    else if (conflict === 'queue') await getDb().prepare("INSERT INTO recognition_jobs (owner_user_id, file_name, file_path, file_hash, original_name, invoice_id) VALUES (1, 'p2.jpg', '/t/p2.jpg', ?, 'p2.jpg', ?)").run('b'.repeat(64), ids[2]);
    else await getDb().prepare("INSERT INTO approval_requests (invoice_id, action, requested_by) VALUES (?, '1c', 1)").run(ids[2]);
    const response = await request(app).post('/api/invoices/merge-selected').set('X-API-Key', key).send({ ids, target_id: ids[0], confirm_different_numbers: true });
    expect(response.status).toBe(conflict === 'foreign' ? 404 : 409);
    for (const id of ids) { expect(await itemCount(id)).toBe(1); expect(await getInvoice(id)).toBeDefined(); }
  });

  it('merges three pages into the selected primary and preserves pre-existing redirects', async () => {
    const key = await setupUser();
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await createInvoiceWithItems({ file: `p${i}.jpg`, supplier: 'X', number: i ? `N-${i}` : null, total: 90, items: [{ total: 30, row_no: i + 1 }] }));
    await getDb().prepare('INSERT INTO invoice_merges (source_id, target_id) VALUES (9999, ?)').run(ids[0]);
    const response = await request(app).post('/api/invoices/merge-selected').set('X-API-Key', key).send({ ids, target_id: ids[1], confirm_different_numbers: true });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ id: ids[1], invoice_number: 'N-1', total_sum: 90, file_name: 'p1.jpg,p0.jpg,p2.jpg' });
    expect(response.body.data.items).toHaveLength(3);
    expect(await invoiceRepo.resolveMergeTarget(9999)).toBe(ids[1]);
    expect(await invoiceRepo.resolveMergeTarget(ids[0])).toBe(ids[1]);
    expect(await invoiceRepo.resolveMergeTarget(ids[2])).toBe(ids[1]);
  });

  it('rolls back all selected pages and their notes when the final recalculation fails', async () => {
    const key = await setupUser();
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await createInvoiceWithItems({ file: `p${i}.jpg`, supplier: 'X', number: 'N', total: 100, items: [{ total: 30, row_no: i + 1 }] }));
    await getDb().prepare("INSERT INTO invoice_comments (invoice_id, owner_user_id, body) VALUES (?, 1, 'rollback note')").run(ids[1]);
    const fail = vi.spyOn(invoiceRepo, 'recalculateTotal').mockRejectedValueOnce(Error('database interrupted'));
    try {
      const response = await request(app).post('/api/invoices/merge-selected').set('X-API-Key', key).send({ ids, target_id: ids[0] });
      expect(response.status).toBe(500);
      for (const id of ids) { expect(await itemCount(id)).toBe(1); expect(await getInvoice(id)).toBeDefined(); }
      expect(await invoiceRepo.resolveMergeTarget(ids[1])).toBeNull();
      expect(await getDb().prepare('SELECT body FROM invoice_comments WHERE invoice_id = ?').get(ids[1])).toMatchObject({ body: 'rollback note' });
    } finally { fail.mockRestore(); }
  });
});
