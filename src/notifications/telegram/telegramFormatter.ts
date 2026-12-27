import type { Invoice } from '../../database/repositories/invoiceRepo';
import type { EventPayload } from '../types';
import { invoiceUrl, invoiceListUrl } from '../../utils/invoiceUrl';
import {
  BATCH_SUMMARY_MAX_LINKS,
  batchHeadline,
  batchInvoiceLabel,
  type BatchFlag,
  type BatchSummary,
} from '../batcher';
import { DEFAULT_LOCALE, FORMAT_LOCALES, formatNumber, type Locale } from '../../i18n/locales';
import { serverT } from '../../i18n/serverT';

// Per-event timestamp. Built from invoice fields directly (no separate event log
// is maintained; the invoice itself is the source of truth for state).
export interface EventState {
  photo_uploaded: Date | null;
  invoice_recognized: Date | null;
  approved_for_1c: Date | null;
  sent_to_1c: Date | null;
}

// Maps the current invoice state to which thread events have happened.
// approved_for_1c: presence of approved_at field.
// invoice_recognized: status='processed' or beyond.
// sent_to_1c: presence of sent_at.
// photo_uploaded: always true once the invoice exists; uses created_at.
export function deriveEventState(invoice: Invoice): EventState {
  const created = invoice.created_at ? new Date(invoice.created_at + 'Z') : null;
  // We don't have a precise timestamp for "recognized" in the schema; use the
  // invoice's created_at as a proxy when the invoice has progressed past parsing.
  // For better timestamps we'd need a separate column. Good enough.
  const recognized =
    invoice.status === 'processed' ||
    invoice.status === 'sent_to_1c' ||
    invoice.approved_for_1c === 1
      ? created
      : null;
  const approved = invoice.approved_at ? new Date(invoice.approved_at + 'Z') : null;
  const sent = invoice.sent_at ? new Date(invoice.sent_at + 'Z') : null;

  return {
    photo_uploaded: created,
    invoice_recognized: recognized,
    approved_for_1c: approved,
    sent_to_1c: sent,
  };
}

function fmtMoney(n: number | null | undefined, locale: Locale = DEFAULT_LOCALE): string {
  if (n == null) return '—';
  return formatNumber(locale, n, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ₽';
}

function fmtTime(d: Date | null, locale: Locale = DEFAULT_LOCALE): string {
  if (!d) return '';
  const fmt = new Intl.DateTimeFormat(FORMAT_LOCALES[locale], {
    timeZone: 'Europe/Moscow',
    hour: '2-digit',
    minute: '2-digit',
  });
  return fmt.format(d);
}

const STEP_ORDER: Array<keyof EventState> = [
  'photo_uploaded',
  'invoice_recognized',
  'approved_for_1c',
  'sent_to_1c',
];

export function buildInvoiceThread(invoice: Invoice, state: EventState, locale: Locale = DEFAULT_LOCALE): string {
  const num = invoice.invoice_number || `#${invoice.id}`;
  const supplier = invoice.supplier || '—';
  const sum = fmtMoney(invoice.total_sum, locale);

  const lines: string[] = [
    `📄 ${serverT(locale, 'notify.label.invoiceNum', { num })}`,
    `${serverT(locale, 'notify.label.supplier')}: ${supplier}`,
    `${serverT(locale, 'notify.label.sum')}: ${sum}`,
    '',
  ];
  if (invoice.supplier_match === 'name') {
    const detail = invoice.supplier_inn_ocr
      ? serverT(locale, 'notify.nameMatchNoCard', { inn: invoice.supplier_inn_ocr })
      : serverT(locale, 'notify.nameMatchNoInn');
    lines.splice(lines.length - 1, 0, `⚠️ ${serverT(locale, 'notify.nameMatchWarn', { detail })}`);
  }

  for (const step of STEP_ORDER) {
    const label = serverT(locale, `notify.step.${step}`);
    const ts = state[step];
    if (ts) {
      lines.push(`✅ ${label} ${fmtTime(ts, locale)}`);
    } else {
      lines.push(`⏳ ${label}`);
    }
  }
  lines.push('', `🔗 ${invoiceUrl(invoice.id)}`);

  return lines.join('\n');
}

export interface ElevatedItem {
  name: string;
  unit: string | null;
  price: number;
  median_price: number;
  deviation_pct: number;
}

export function buildUrgentMessage(
  eventType: 'recognition_error' | 'suspicious_total' | 'elevated_prices' | 'sber_payment_overdue',
  payload: EventPayload,
  locale: Locale = DEFAULT_LOCALE,
): string {
  const num = payload.invoice_number ? String(payload.invoice_number) : `#${payload.invoice_id}`;
  const supplier = payload.supplier ? String(payload.supplier) : '—';
  const sum = fmtMoney(payload.total_sum as number | null | undefined, locale);

  if (eventType === 'sber_payment_overdue') {
    const days = payload.days_overdue != null ? Number(payload.days_overdue) : null;
    const created = payload.created_at ? String(payload.created_at) : null;
    const daysText = days != null && Number.isFinite(days)
      ? ` ${serverT(locale, 'notify.overdueDays', { days })}`
      : '';
    const lines = [
      `⏰ ${serverT(locale, 'notify.event.sber_payment_overdue')}${daysText}`,
      `${serverT(locale, 'notify.label.invoice')}: ${num}`,
      `${serverT(locale, 'notify.label.supplier')}: ${supplier}`,
      `${serverT(locale, 'notify.label.sum')}: ${sum}`,
    ];
    if (created) lines.push(`${serverT(locale, 'notify.label.uploaded')}: ${created}`);
    lines.push('', `🔗 ${invoiceUrl(Number(payload.invoice_id))}`);
    return lines.join('\n');
  }

  if (eventType === 'recognition_error') {
    const err = payload.error_message ? String(payload.error_message) : serverT(locale, 'notify.label.noDescription');
    return [
      `🚨 ${serverT(locale, 'notify.event.recognition_error')}`,
      `${serverT(locale, 'notify.label.invoice')}: ${num}`,
      `${serverT(locale, 'notify.label.supplier')}: ${supplier}`,
      ``,
      `${serverT(locale, 'notify.label.reason')}: ${err}`,
      ``,
      `🔗 ${invoiceUrl(Number(payload.invoice_id))}`,
    ].join('\n');
  }

  if (eventType === 'elevated_prices') {
    const items = Array.isArray(payload.elevated_items) ? (payload.elevated_items as ElevatedItem[]) : [];
    const lines: string[] = [
      `⚠️ ${serverT(locale, 'notify.elevatedHeader')}`,
      `${serverT(locale, 'notify.label.invoice')}: ${num}`,
      `${serverT(locale, 'notify.label.supplier')}: ${supplier}`,
      ``,
      serverT(locale, 'notify.elevatedCount', { count: items.length }),
    ];
    const sorted = [...items].sort((a, b) => b.deviation_pct - a.deviation_pct);
    const shown = sorted.slice(0, 15);
    for (const it of shown) {
      const unit = it.unit ? `/${it.unit}` : '';
      const dev = Math.round(it.deviation_pct);
      lines.push(`• ${it.name} — ${fmtMoney(it.price, locale)}${unit} (${serverT(locale, 'notify.usualPrice', { price: fmtMoney(it.median_price, locale) })}, +${dev}%)`);
    }
    if (sorted.length > shown.length) {
      lines.push(serverT(locale, 'notify.label.more', { count: sorted.length - shown.length }));
    }
    lines.push('', `🔗 ${invoiceUrl(Number(payload.invoice_id))}`);
    return lines.join('\n');
  }

  const itemsTotal = payload.items_total != null ? fmtMoney(payload.items_total as number, locale) : null;
  const lines = [
    `⚠️ ${serverT(locale, 'notify.event.suspicious_total')}`,
    `${serverT(locale, 'notify.label.invoice')}: ${num}`,
    `${serverT(locale, 'notify.label.supplier')}: ${supplier}`,
    `${serverT(locale, 'notify.label.docSum')}: ${sum}`,
  ];
  if (itemsTotal) lines.push(`${serverT(locale, 'notify.label.itemsSum')}: ${itemsTotal}`);
  lines.push('', `🔗 ${invoiceUrl(Number(payload.invoice_id))}`);
  return lines.join('\n');
}

const BATCH_FLAG_EMOJI: Record<BatchFlag, string> = {
  error: '🚨',
  suspicious: '⚠️',
  elevated: '📈',
};

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function buildBatchSummaryMessage(s: BatchSummary, locale: Locale = DEFAULT_LOCALE): string {
  const lines = [`📦 ${batchHeadline(s)}`];
  const shown = s.invoices.slice(0, BATCH_SUMMARY_MAX_LINKS);
  if (shown.length) lines.push('');
  for (const inv of shown) {
    const supplier = inv.supplier ? ` · ${truncate(inv.supplier, 40)}` : '';
    const flags = inv.flags.length
      ? ` — ${inv.flags.map(f => `${BATCH_FLAG_EMOJI[f]} ${serverT(locale, `notify.batch.flag.${f}`)}`).join(', ')}`
      : '';
    lines.push(`• ${batchInvoiceLabel(inv)}${supplier}${flags}`, `  ${invoiceUrl(inv.id)}`);
  }
  if (s.invoices.length > shown.length) {
    lines.push(`${serverT(locale, 'notify.label.more', { count: s.invoices.length - shown.length })}: ${invoiceListUrl()}`);
  }
  lines.push('', serverT(locale, 'notify.batch.footer'));
  return lines.join('\n');
}
