import { getDb } from '../database/db';
import { invoiceRepo, type Invoice } from '../database/repositories/invoiceRepo';
import { mergeBlockedByNumber } from './mergeDecision';
import { bankNameForBik } from '../ocr/supplierBank';
import { isXmlInvoice } from '../xml';
import { acquireRecognitionActivity } from './recognitionActivity';
import { logEdit } from '../database/repositories/editLogRepo';

export class ManualMergeError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** Keep the source until all its items, source regions and page links have moved. */
export async function mergeInvoicePages(sourceId: number, targetId: number, owner: number) {
  return mergePages([sourceId], targetId, owner, {});
}

/** Явное действие человека; автоматические пути не могут разрешить разные номера. */
export async function mergeSelectedInvoicePages(ids: number[], targetId: number, owner: number, confirmDifferentNumbers = false) {
  if (!Array.isArray(ids) || ids.length < 2 || ids.length > 20 || new Set(ids).size !== ids.length
    || ids.some(id => !Number.isSafeInteger(id) || id <= 0) || !ids.includes(targetId)) {
    throw new ManualMergeError(400, 'Выберите от 2 до 20 разных накладных и основную карточку из выбранных.');
  }
  return mergePages(ids.filter(id => id !== targetId), targetId, owner, { selected: true, confirmDifferentNumbers });
}

async function mergePages(sourceIds: number[], targetId: number, owner: number, options: { selected?: boolean; confirmDifferentNumbers?: boolean }) {
  const ids = [targetId, ...sourceIds];
  const release = acquireRecognitionActivity();
  if (!release) throw new ManualMergeError(409, 'Сейчас идёт распознавание. Повторите объединение после его завершения.');
  try {
    return await getDb().transaction(async db => {
      // Lock in a stable order, and coordinate with the persistent worker across processes.
      const held = await db.prepare('SELECT expires_at > NOW() AS busy FROM recognition_worker_lease WHERE id = 1 FOR UPDATE').get<{ busy: number }>();
      if (held?.busy) throw new ManualMergeError(409, 'Сейчас идёт распознавание. Дождитесь его завершения.');
      const placeholders = ids.map(() => '?').join(',');
      const rows = await db.prepare(`SELECT * FROM invoices WHERE id IN (${placeholders}) ORDER BY id FOR UPDATE`).all<Invoice>(...ids);
      const target = rows.find(row => row.id === targetId);
      if (!target || rows.length !== ids.length || rows.some(row => row.owner_user_id !== owner)) throw new ManualMergeError(404, 'Накладная не найдена');
      const ordered = ids.map(id => rows.find(row => row.id === id)!);
      if (rows.some(isXmlInvoice)) throw new ManualMergeError(409, 'XML содержит цельный документ — объединять его с фотографиями нельзя.');
      const differentNumbers = rows.some(a => rows.some(b => mergeBlockedByNumber(a, b)));
      if (differentNumbers && !options.confirmDifferentNumbers) {
        throw new ManualMergeError(409, 'У накладных разные номера. Подтвердите, что на фото один документ с ошибкой в распознанном номере.');
      }
      for (const field of ['invoice_date', 'supplier_inn'] as const) {
        if (new Set(rows.map(row => row[field]).filter(Boolean)).size > 1) {
          throw new ManualMergeError(409, 'У накладных различаются дата или ИНН поставщика. Объединять их нельзя.');
        }
      }
      const payment = await db.prepare(`SELECT id FROM sber_payments WHERE invoice_id IN (${placeholders}) ${options.selected ? '' : "AND status <> 'failed'"} LIMIT 1`).get(...ids);
      if (payment || rows.some(row => row.paid_externally)) throw new ManualMergeError(409, 'У накладной уже есть оплата или платёжный документ. Сначала проверьте оплату.');
      if (options.selected && rows.some(row => row.status !== 'processed' || row.approved_for_1c || row.onec_pulled_at || row.onec_document_ref)) {
        throw new ManualMergeError(409, 'Объединять можно обработанные накладные, ещё не отправленные в 1С. Сначала отзовите отправку.');
      }
      if (options.selected && await db.prepare(`SELECT id FROM approval_requests WHERE invoice_id IN (${placeholders}) AND status IN ('pending','approved') LIMIT 1`).get(...ids)) {
        throw new ManualMergeError(409, 'Накладная находится на согласовании или уже согласована. Сначала отмените согласование.');
      }
      if (rows.some(row => ['new', 'ocr_processing', 'parsing', 'waiting_ai', 'error', 'duplicate'].includes(row.status) || row.duplicate_of)) {
        throw new ManualMergeError(409, 'Сначала завершите распознавание обеих страниц и проверьте дубликаты.');
      }
      const pending = await db.prepare(`SELECT id FROM recognition_jobs WHERE state IN ('queued','processing','retry') AND (invoice_id IN (${placeholders}) OR (owner_user_id = ? AND file_hash IN (${placeholders}))) LIMIT 1`)
        .get(...ids, owner, ...ordered.map(row => row.file_hash));
      if (pending) throw new ManualMergeError(409, 'Страница ещё находится в очереди распознавания. Дождитесь завершения.');
      // Все проверки всего набора завершены до первого изменения.
      for (const source of ordered.slice(1)) {
        const sourceId = source.id;
        await db.prepare(`INSERT INTO invoice_source_regions (invoice_id, filename, target_key, x, y, width, height, printed_text, origin)
          SELECT ?, s.filename, s.target_key, s.x, s.y, s.width, s.height, s.printed_text, s.origin FROM invoice_source_regions s WHERE s.invoice_id = ?
          ON DUPLICATE KEY UPDATE invoice_source_regions.id = invoice_source_regions.id`).run(targetId, sourceId);
        await db.prepare('DELETE FROM invoice_source_regions WHERE invoice_id = ?').run(sourceId);
        await db.prepare('UPDATE invoice_items SET invoice_id = ?, qty_confirmed = 0, qty_confirmed_at = NULL, qty_confirmed_by = NULL WHERE invoice_id = ?').run(targetId, sourceId);
        if (options.selected) {
          await db.prepare('UPDATE invoice_comments SET invoice_id = ? WHERE invoice_id = ?').run(targetId, sourceId);
          await db.prepare('UPDATE edit_log SET invoice_id = ? WHERE invoice_id = ?').run(targetId, sourceId);
          // Архивные снимки доступны для аудита, но не подменяют baseline основной карточки.
          await db.prepare("UPDATE invoice_snapshots SET invoice_id = ?, kind = CASE WHEN kind IN ('baseline','recognized') THEN CONCAT('merge_', kind) ELSE kind END WHERE invoice_id = ?").run(targetId, sourceId);
        }
        await db.prepare('UPDATE invoice_merges SET target_id = ? WHERE target_id = ?').run(targetId, sourceId);
        await db.prepare('INSERT INTO invoice_merges (source_id, target_id) VALUES (?, ?) ON DUPLICATE KEY UPDATE target_id = VALUES(target_id)').run(sourceId, targetId);
        await db.prepare('UPDATE recognition_jobs SET invoice_id = ? WHERE invoice_id = ?').run(targetId, sourceId);
        await db.prepare('DELETE FROM invoices WHERE id = ?').run(sourceId);
      }
      const files = [...new Set(ordered.flatMap(row => (row.file_name || '').split(',').map(v => v.trim()).filter(Boolean)))].join(',');
      const raw = ordered.map(row => row.raw_text).filter(Boolean).join('\n\n--- СТРАНИЦА ---\n\n');
      const header = (field: 'invoice_number' | 'invoice_date' | 'supplier' | 'supplier_inn') => ordered.find(row => row[field])?.[field] ?? null;
      const bankName = ordered.map(row => bankNameForBik(row, target.supplier_bik)).find(Boolean);
      await db.prepare(`UPDATE invoices SET file_name = ?, raw_text = ?, total_sum = ?, pages_confirmed = 0,
        invoice_number = COALESCE(NULLIF(invoice_number, ''), ?), invoice_date = COALESCE(invoice_date, ?),
        supplier = COALESCE(NULLIF(supplier, ''), ?), supplier_inn = COALESCE(NULLIF(supplier_inn, ''), ?),
        supplier_bank_name = COALESCE(NULLIF(supplier_bank_name, ''), ?)
        WHERE id = ?`).run(files, raw || null, Math.max(...ordered.map(row => Number(row.total_sum || 0))),
          header('invoice_number'), header('invoice_date'), header('supplier'), header('supplier_inn'), bankName ?? null, targetId);
      if (options.selected) {
        await db.prepare(`UPDATE invoices SET attr_checked_number = 0, attr_checked_date = 0, attr_checked_supplier = 0,
          attr_checked_total = 0, attr_checked_vat = 0, attr_checked_vat_rate = 0 WHERE id = ?`).run(targetId);
        await logEdit({
          ownerUserId: owner, userId: owner, invoiceId: targetId, entity: 'invoice', field: 'merge_selected',
          oldValue: ordered.map(row => `№ ${row.invoice_number || 'без номера'} (#${row.id})`).join('; '),
          newValue: `№ ${header('invoice_number') || 'без номера'} (#${targetId})`,
          context: { target_id: targetId, files, confirm_different_numbers: options.confirmDifferentNumbers === true,
            pages: ordered.map(row => ({ id: row.id, invoice_number: row.invoice_number, invoice_date: row.invoice_date, supplier: row.supplier, supplier_inn: row.supplier_inn, total_sum: row.total_sum, file_name: row.file_name })) },
        }, db);
      }
      await invoiceRepo.recalculateTotal(targetId, { forceDerive: true }, db);
      return { files, previousFiles: target.file_name };
    });
  } finally { release(); }
}
