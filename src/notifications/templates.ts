import type { EventType, EventPayload } from './types';
import { batchHeadline, batchInvoiceLabel, type BatchFlag, type BatchSummary } from './batcher';
import { DEFAULT_LOCALE, FORMAT_LOCALES, formatNumber, type Locale } from '../i18n/locales';
import { serverT } from '../i18n/serverT';

interface RenderedEmail {
  subject: string;
  html: string;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtMoney(n: number | null | undefined, locale: Locale = DEFAULT_LOCALE): string {
  if (n == null) return '—';
  return formatNumber(locale, n, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ₽';
}

function invoiceHeaderHtml(p: EventPayload, baseUrl: string, locale: Locale): string {
  const num = p.invoice_number ? escapeHtml(String(p.invoice_number)) : `#${p.invoice_id}`;
  const supplier = p.supplier ? escapeHtml(String(p.supplier)) : '—';
  const link = `${baseUrl}/app.html#/invoices/${p.invoice_id}`;
  return `
    <p style="margin:0 0 8px"><b>${escapeHtml(serverT(locale, 'notify.label.invoice'))}:</b> <a href="${link}" style="color:#1a6ed8">№ ${num}</a></p>
    <p style="margin:0 0 8px"><b>${escapeHtml(serverT(locale, 'notify.label.supplier'))}:</b> ${supplier}</p>
    <p style="margin:0 0 8px"><b>${escapeHtml(serverT(locale, 'notify.label.sum'))}:</b> ${fmtMoney(p.total_sum as number | null | undefined, locale)}</p>
  `;
}

export function renderRealtime(
  eventType: EventType,
  payload: EventPayload,
  baseUrl = 'https://scanflow.ru',
  locale: Locale = DEFAULT_LOCALE,
): RenderedEmail {
  const label = serverT(locale, `notify.event.${eventType}`);
  const headerHtml = invoiceHeaderHtml(payload, baseUrl, locale);

  let extra = '';
  if (eventType === 'recognition_error' && payload.error_message) {
    extra = `<p style="margin:8px 0 0;color:#b91c1c"><b>${escapeHtml(serverT(locale, 'notify.label.error'))}:</b> ${escapeHtml(String(payload.error_message))}</p>`;
  }
  if (eventType === 'suspicious_total' && payload.items_total != null) {
    extra = `<p style="margin:8px 0 0;color:#b45309"><b>${escapeHtml(serverT(locale, 'notify.label.itemsSum'))}:</b> ${fmtMoney(payload.items_total as number, locale)} <i>(${escapeHtml(serverT(locale, 'notify.label.itemsSumMismatch'))})</i></p>`;
  }
  if (eventType === 'sber_payment_overdue') {
    const days = payload.days_overdue != null ? Number(payload.days_overdue) : null;
    const created = payload.created_at ? escapeHtml(String(payload.created_at)) : null;
    const daysText = days != null && Number.isFinite(days)
      ? ` ${serverT(locale, 'notify.overdueDays', { days })}`
      : '';
    extra = `<p style="margin:8px 0 0;color:#b45309"><b>⏰ ${escapeHtml(label)}${escapeHtml(daysText)}.</b>${created ? ` ${escapeHtml(serverT(locale, 'notify.label.uploaded'))} ${created}.` : ''}</p>`;
  }
  if (eventType === 'elevated_prices' && Array.isArray(payload.elevated_items)) {
    const items = payload.elevated_items as Array<{ name: string; unit: string | null; price: number; median_price: number; deviation_pct: number }>;
    const sorted = [...items].sort((a, b) => b.deviation_pct - a.deviation_pct).slice(0, 30);
    const rows = sorted.map(it => {
      const unit = it.unit ? `/${escapeHtml(it.unit)}` : '';
      const dev = Math.round(it.deviation_pct);
      const color = it.deviation_pct > 50 ? '#b91c1c' : it.deviation_pct > 25 ? '#c2410c' : '#b45309';
      return `<tr>
        <td style="padding:6px 10px;border-bottom:1px solid #e8e8e8">${escapeHtml(it.name)}</td>
        <td style="padding:6px 10px;border-bottom:1px solid #e8e8e8;text-align:right;white-space:nowrap">${fmtMoney(it.price, locale)}${unit}</td>
        <td style="padding:6px 10px;border-bottom:1px solid #e8e8e8;text-align:right;white-space:nowrap;color:#737373">${fmtMoney(it.median_price, locale)}</td>
        <td style="padding:6px 10px;border-bottom:1px solid #e8e8e8;text-align:right;font-weight:700;color:${color}">+${dev}%</td>
      </tr>`;
    }).join('');
    const more = items.length > sorted.length
      ? `<p style="margin:6px 0 0;font-size:12px;color:#737373">${escapeHtml(serverT(locale, 'notify.label.more', { count: items.length - sorted.length }))}</p>`
      : '';
    extra = `
      <p style="margin:12px 0 6px;color:#b45309"><b>${escapeHtml(serverT(locale, 'notify.elevatedCount', { count: items.length }))}</b></p>
      <table style="width:100%;border-collapse:collapse;font-size:13px;border:1px solid #e8e8e8;border-radius:8px;overflow:hidden">
        <thead>
          <tr style="background:#f4f4f4;color:#737373;text-transform:uppercase;font-size:11px;letter-spacing:0.4px">
            <th style="padding:8px 10px;text-align:left">${escapeHtml(serverT(locale, 'notify.label.item'))}</th>
            <th style="padding:8px 10px;text-align:right">${escapeHtml(serverT(locale, 'notify.label.price'))}</th>
            <th style="padding:8px 10px;text-align:right">${escapeHtml(serverT(locale, 'notify.label.usual'))}</th>
            <th style="padding:8px 10px;text-align:right">Δ</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>${more}`;
  }

  const html = `
    <div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px">
      <h3 style="color:#171717;margin:0 0 12px">${escapeHtml(label)}</h3>
      ${headerHtml}
      ${extra}
      <p style="color:#737373;font-size:12px;margin-top:16px">ScanFlow · ${new Date().toLocaleString(FORMAT_LOCALES[locale])}</p>
    </div>
  `;
  return { subject: label, html };
}

const BATCH_EMAIL_MAX_ROWS = 50;

/** Письмо-сводка пакетной загрузки (п.19) — пара к Telegram-сводке, одно на пачку. */
export function renderBatchSummary(
  s: BatchSummary,
  baseUrl = 'https://scanflow.ru',
  locale: Locale = DEFAULT_LOCALE,
): RenderedEmail {
  const td = 'padding:6px 10px;border-bottom:1px solid #e8e8e8';
  const flagLabel = (f: BatchFlag) => serverT(locale, `notify.batch.flag.${f}`);
  const rows = s.invoices.slice(0, BATCH_EMAIL_MAX_ROWS).map(inv => {
    const link = `${baseUrl}/app.html#/invoices/${inv.id}`;
    const flags = inv.flags.map(flagLabel).join(', ');
    return `<tr>
        <td style="${td};white-space:nowrap"><a href="${link}" style="color:#1a6ed8">${escapeHtml(batchInvoiceLabel(inv))}</a></td>
        <td style="${td}">${inv.supplier ? escapeHtml(inv.supplier) : '—'}</td>
        <td style="${td};color:#b45309">${escapeHtml(flags)}</td>
      </tr>`;
  }).join('');
  const more = s.invoices.length > BATCH_EMAIL_MAX_ROWS
    ? `<p style="margin:6px 0 0;font-size:12px;color:#737373">${escapeHtml(serverT(locale, 'notify.label.more', { count: s.invoices.length - BATCH_EMAIL_MAX_ROWS }))}</p>`
    : '';
  const table = rows ? `
      <table style="width:100%;border-collapse:collapse;font-size:13px;border:1px solid #e8e8e8">
        <thead>
          <tr style="background:#f4f4f4;color:#737373;text-transform:uppercase;font-size:11px;letter-spacing:0.4px">
            <th style="padding:8px 10px;text-align:left">${escapeHtml(serverT(locale, 'notify.label.invoice'))}</th>
            <th style="padding:8px 10px;text-align:left">${escapeHtml(serverT(locale, 'notify.label.supplier'))}</th>
            <th style="padding:8px 10px;text-align:left">${escapeHtml(serverT(locale, 'notify.label.attention'))}</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>${more}` : '';
  const html = `
    <div style="font-family:system-ui,-apple-system,sans-serif;max-width:640px">
      <h3 style="color:#171717;margin:0 0 12px">${escapeHtml(serverT(locale, 'notify.batch.title'))}</h3>
      <p style="margin:0 0 12px">${escapeHtml(batchHeadline(s))}</p>
      ${table}
      <p style="color:#737373;font-size:12px;margin-top:16px">${escapeHtml(serverT(locale, 'notify.batch.footer'))} ScanFlow · ${new Date().toLocaleString(FORMAT_LOCALES[locale])}</p>
    </div>
  `;
  return { subject: serverT(locale, 'notify.batch.subject', { count: s.uploaded }), html };
}
