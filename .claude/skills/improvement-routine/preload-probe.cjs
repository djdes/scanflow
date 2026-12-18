// Проверка Speculation Rules в настоящем Chromium через CDP Preload.
// Тег на месте ≠ предзагрузка работает: шаблон «/*\?*» в `not` молча
// исключает все ссылки (найдено 14.12.2026 на scanflow).
// node preload-probe.cjs <url> [css-селектор ссылки для наведения]
const { chromium } = require('playwright');
(async () => {
  const [url, hover = 'a[href="/blog"]'] = process.argv.slice(2);
  const b = await chromium.launch(); const p = await b.newPage();
  const c = await p.context().newCDPSession(p);
  const ev = [];
  c.on('Preload.ruleSetUpdated', e => ev.push(`правила: ${e.ruleSet.errorType || 'ok'} ${e.ruleSet.errorMessage || ''}`));
  c.on('Preload.preloadingAttemptSourcesUpdated', e => ev.push(`кандидатов: ${e.preloadingAttemptSources.length}`));
  c.on('Preload.prefetchStatusUpdated', e => ev.push(`prefetch ${e.prefetchUrl} ${e.status}`));
  await c.send('Preload.enable');
  await p.goto(url, { waitUntil: 'networkidle' });
  const l = p.locator(`${hover}:visible`).first();
  if (await l.count()) { await l.scrollIntoViewIfNeeded(); await l.hover(); }
  await p.waitForTimeout(1500);
  console.log([...new Set(ev)].join('\n') || 'Speculation Rules на странице нет');
  await b.close();
})();
