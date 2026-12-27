import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractHtmlCatalog, localizePublicHtml, textKey } from '../../src/i18n/htmlLocalizer';
import { clearMergedCatalogCache, writeTranslationOverridesSnapshot } from '../../src/translations/snapshots';
import { buildAutoTranslatePrompt, hasUnexpectedCyrillic, parseAutoTranslateReply } from '../../src/translations/autoTranslate';
import { renderAuthEmailHtml } from '../../src/utils/mailer';
import { renderRealtime } from '../../src/notifications/templates';
import { buildInvoiceThread, buildUrgentMessage } from '../../src/notifications/telegram/telegramFormatter';
import { pushMessage, pushBatchMessage } from '../../src/notifications/pushMessages';
import { buildWeeklyPriceDigestMessage } from '../../src/notifications/priceDigest';

const prevPromoDir = process.env.PROMO_CACHE_DIR;

afterEach(() => {
  if (prevPromoDir === undefined) delete process.env.PROMO_CACHE_DIR;
  else process.env.PROMO_CACHE_DIR = prevPromoDir;
  clearMergedCatalogCache();
});

describe('server localization, JSON-LD, blog dates and auto-translate guards', () => {
  it('rejects unexpected Cyrillic in non-Cyrillic locales while allowing brands and Cyrillic locales', () => {
    expect(hasUnexpectedCyrillic('en', 'Invoice saved successfully')).toBe(false);
    expect(hasUnexpectedCyrillic('en', 'Upload to 1С:УНФ and СберБизнес')).toBe(false);
    expect(hasUnexpectedCyrillic('en', 'Накладная сохранена')).toBe(true);
    expect(hasUnexpectedCyrillic('uz', 'Неизвестная ошибка')).toBe(true);
    expect(hasUnexpectedCyrillic('kk', 'Жүкқұжат сақталды')).toBe(false);
    expect(hasUnexpectedCyrillic('be', 'Накладная захавана')).toBe(false);

    const reply = parseAutoTranslateReply(
      JSON.stringify({ k1: 'Save invoice', k2: 'Сохранить накладную' }),
      [{ key: 'k1', ru: 'Сохранить накладную' }, { key: 'k2', ru: 'Сохранить накладную' }],
      'en',
    );
    expect(reply.accepted).toEqual({ k1: 'Save invoice' });
    expect(reply.rejected).toEqual(['k2']);

    const prompt = buildAutoTranslatePrompt('de', [{ key: 'k1', ru: 'Накладная' }]);
    expect(prompt.system).toContain('Domain glossary');
    expect(prompt.system).toContain('goods receipt');
  });

  it('localizes JSON-LD text, inLanguage, URLs and <time datetime> dates', () => {
    const html = `<!doctype html><html lang="ru"><head>
      <link rel="canonical" href="https://scanflow.ru/blog">
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"CollectionPage","name":"Блог ScanFlow","inLanguage":"ru","url":"https://scanflow.ru/blog"}</script>
    </head><body><time datetime="2026-05-11">11 мая 2026</time><div class="blog-card-meta"><b>5</b> мин · </div></body></html>`;
    const catalog = extractHtmlCatalog(html, 'blogIndex');
    expect(Object.values(catalog)).toContain('Блог ScanFlow');

    const out = localizePublicHtml({
      html,
      scope: 'blogIndex',
      locale: 'en',
      basePath: '/blog',
      translations: { [textKey('blogIndex', 'Блог ScanFlow')]: 'ScanFlow Blog' },
      clientMessages: { 'notify.blog.min': 'min' },
    });
    expect(out).toContain('"name":"ScanFlow Blog"');
    expect(out).toContain('"inLanguage":"en"');
    expect(out).toContain('"url":"https://scanflow.ru/en/blog"');
    expect(out).toContain('11 May 2026');
    expect(out).toContain('<b>5</b> min ·');
  });

  it('renders localized emails, Telegram threads/alerts, price digest and Web Push from disk snapshot', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-srv-i18n-'));
    try {
      process.env.PROMO_CACHE_DIR = tmp;
      clearMergedCatalogCache();
      writeTranslationOverridesSnapshot('en', {
        'email.welcome.heading': 'Welcome to ScanFlow!',
        'email.field.login': 'Login',
        'email.cta.openCabinet': 'Open cabinet →',
        'notify.event.invoice_recognized': 'Invoice recognized',
        'notify.label.invoice': 'Invoice',
        'notify.label.invoiceNum': 'Invoice #{num}',
        'notify.label.supplier': 'Supplier',
        'notify.label.sum': 'Total',
        'notify.step.photo_uploaded': 'Uploaded',
        'notify.step.invoice_recognized': 'Recognized',
        'notify.step.approved_for_1c': 'Approved',
        'notify.step.sent_to_1c': 'Sent to 1C',
        'notify.event.recognition_error': 'Recognition error',
        'notify.label.reason': 'Reason',
        'notify.push.recognizedTitle': 'Invoice ready',
        'notify.push.batchOkTitle': '{count, plural, one {# invoice ready} other {# invoices ready}}',
        'notify.push.batchOkBody': 'Ready to review.',
        'notify.digest.title': 'Weekly price increases',
        'notify.digest.link': 'Price history: {link}',
      }, tmp);

      const mailHtml = renderAuthEmailHtml({
        kind: 'welcome',
        username: 'alice',
        password: 'secret',
        magicUrl: 'https://scanflow.ru/magic/abc',
        locale: 'en',
      });
      expect(mailHtml).toContain('<html lang="en">');
      expect(mailHtml).toContain('Welcome to ScanFlow!');
      expect(mailHtml).toContain('Open cabinet →');

      const rt = renderRealtime('invoice_recognized', { invoice_id: 7, invoice_number: 'A-1', supplier: 'Acme', total_sum: 1200 }, 'https://scanflow.ru', 'en');
      expect(rt.subject).toBe('Invoice recognized');
      expect(rt.html).toContain('Supplier:');

      const thread = buildInvoiceThread(
        { id: 7, invoice_number: 'A-1', supplier: 'Acme', total_sum: 1200 } as never,
        { photo_uploaded: new Date('2026-12-27T08:00:00Z'), invoice_recognized: null, approved_for_1c: null, sent_to_1c: null },
        'en',
      );
      expect(thread).toContain('Invoice #A-1');
      expect(thread).toContain('Uploaded');

      const urgent = buildUrgentMessage('recognition_error', { invoice_id: 7, error_message: 'blurry' }, 'en');
      expect(urgent).toContain('Recognition error');
      expect(urgent).toContain('Reason: blurry');

      const push = pushMessage('invoice_recognized', { invoice_id: 7 }, { id: 7, supplier: 'Acme', total_sum: 1200 }, 'en');
      expect(push?.title).toBe('Invoice ready');
      expect(push?.lang).toBe('en');

      const batchPush = pushBatchMessage({ uploaded: 3, recognized: 3, errors: [] }, 'en');
      expect(batchPush?.title).toBe('3 invoices ready');
      expect(batchPush?.body).toBe('Ready to review.');

      const digest = buildWeeklyPriceDigestMessage([
        { name: 'Tomatoes', unit: 'kg', supplier: 'Acme', from_price: 100, to_price: 120, change_pct: 20, impact_rub: null } as never,
      ], { locale: 'en', link: 'https://scanflow.ru/app.html#/analytics/prices' });
      expect(digest).toContain('Weekly price increases');
      expect(digest).toContain('Price history:');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
