import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/utils/mailer', () => ({ sendMail: vi.fn(), sendErrorEmail: vi.fn() }));

import { classifyPayment } from '../../src/api/routes/operations';
import type { ReconciliationRow } from '../../src/database/repositories/operationsRepo';

const base: ReconciliationRow = {
  invoice_id: 1, invoice_number: '1', invoice_date: '2026-01-01', supplier: 'ООО', total_sum: 100,
  payment_id: null, payment_status: null, payment_bank_status: null, paid_externally: 0,
  payment_amount: null, payment_number: null, payment_created_at: null,
  statement_id: null, statement_date: null, statement_amount: null, statement_purpose: null, statement_match_score: null,
  payment_terms_days: 7, due_date: '2026-01-08', payment_priority: 'normal', payment_hold_reason: null,
};

describe('operations: payment reconciliation status', () => {
  it('a payment executed by the bank (IMPLEMENTED) is paid, not a draft', () => {
    const r = classifyPayment({ ...base, payment_id: 5, payment_status: 'created', payment_bank_status: 'IMPLEMENTED', payment_amount: 100 });
    expect(r.code).toBe('paid');
  });
  it('a refused payment is an error', () => {
    expect(classifyPayment({ ...base, payment_id: 5, payment_status: 'created', payment_bank_status: 'REFUSEDBYBANK', payment_amount: 100 }).code).toBe('failed');
  });
  it('a draft waiting for signature stays a draft', () => {
    expect(classifyPayment({ ...base, payment_id: 5, payment_status: 'created', payment_bank_status: 'CREATED', payment_amount: 100 }).label).toBe('Черновик создан');
  });
  it('marked as paid outside the service is not overdue', () => {
    expect(classifyPayment({ ...base, paid_externally: 1 }).code).toBe('paid');
    expect(classifyPayment(base).code).toBe('overdue');
  });
});
