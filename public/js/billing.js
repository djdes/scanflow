/* global App */
const Billing = {
  data: null,
  requestId: 0,

  async load() {
    const container = document.getElementById('billing-content');
    if (!container) return;
    const requestId = ++this.requestId;
    container.setAttribute('aria-busy', 'true');
    if (!this.data) container.innerHTML = '<div class="billing-loading" role="status"><span class="sr-only">Загружаем сведения об оплате</span><div></div><div></div><div></div></div>';
    try {
      const { data } = await App.apiJson('/billing');
      if (requestId !== this.requestId) return;
      if (!data || data.mode !== 'beta' || !Array.isArray(data.plans) || data.payments?.enabled !== false) {
        throw new Error('Не удалось получить сведения об оплате');
      }
      this.data = data;
      if (window.SfI18n) {
        window.SfI18n.fetchRates().then(() => {
          if (requestId === this.requestId && this.data) this.render();
        }).catch(() => {});
      }
      this.render();
    } catch (error) {
      if (requestId !== this.requestId) return;
      if (this.data) return App.notify('Не удалось обновить сведения об оплате', 'error');
      container.innerHTML = `<div class="billing-error" role="alert"><h2>Не удалось загрузить раздел</h2><p>${App.esc(error.message || 'Проверьте подключение и попробуйте ещё раз.')}</p><button type="button" class="btn btn-outline" onclick="Billing.load()">Попробовать снова</button></div>`;
    } finally {
      if (requestId === this.requestId) container.setAttribute('aria-busy', 'false');
    }
  },

  money(kopecks) {
    const rub = kopecks / 100;
    const fmt = window.SfI18n ? window.SfI18n.formatNumber(rub) : new Intl.NumberFormat('ru-RU').format(rub);
    return fmt + ' ₽';
  },

  approxMoney(kopecks) {
    if (!window.SfI18n || !window.SfI18n.rates || window.SfI18n.currency === 'RUB') return '';
    const est = window.SfI18n.estimateFromRub(kopecks / 100);
    return est ? `<span class="sf-price-approx" data-no-translate>${App.esc(est)}</span>` : '';
  },

  renderCurrencyBar() {
    if (!window.SfI18n) return '';
    const e = App.esc;
    const cur = window.SfI18n.currency;
    const rates = window.SfI18n.rates;
    const options = window.SfI18n.currencies().map(c =>
      `<option value="${e(c)}"${c === cur ? ' selected' : ''}>${e(c)}</option>`).join('');
    const note = cur !== 'RUB'
      ? (rates && rates.available && rates.date
        ? e(window.SfI18n.t('currency.rateNotice', { date: rates.date }, `Примерно по курсу Банка России от ${rates.date}. Оплата всегда в рублях.`))
        : e(window.SfI18n.t('currency.unavailable', null, 'Курсы валют сейчас недоступны — показаны цены в рублях.')))
      : '';
    return `<div class="sf-currency-bar" data-no-translate><label>${e(window.SfI18n.t('currency.label', null, 'Валюта показа'))} <select class="sf-currency-select" id="billing-currency-select">${options}</select></label>${note ? `<span>${note}</span>` : ''}</div>`;
  },






  render() {
    const container = document.getElementById('billing-content');
    if (!container || !this.data) return;
    const e = App.esc;
    const state = new URLSearchParams(location.hash.split('?')[1] || '').get('payment');
    const returnNote = ['returned', 'cancelled'].includes(state)
      ? '<div class="billing-return" role="status">Вы вернулись в раздел оплаты. Приём платежей ещё не открыт; статус доступа не изменился.</div>' : '';
    const sub = this.data.subscription || {};
    const hasCustomPlan = !!sub.planId;
    const accessTitle = hasCustomPlan ? `Тариф «${e(sub.name)}»` : 'Пользуйтесь бесплатно';
    const limitNote = sub.pageLimit != null
      ? `Лимит вашего аккаунта: ${e(new Intl.NumberFormat('ru-RU').format(sub.pageLimit))} страниц в месяц.`
      : 'Во время открытой беты все возможности ScanFlow доступны без оплаты и лимита страниц. О переходе на платные тарифы предупредим заранее.';
    const validUntil = sub.nextPaymentAt ? `<p class="billing-valid">Действует до ${e(App.formatDate(sub.nextPaymentAt))}</p>` : '';
    const priceRub = sub.monthlyPriceKopecks ? new Intl.NumberFormat('ru-RU').format(sub.monthlyPriceKopecks / 100) : '0';
    const current = hasCustomPlan ? sub.planId : null;
    const open = Array.from(container.querySelectorAll('details'), el => el.open);

    // Открытая бета (2026-11-17): платить нечем и не за что — без пустых «Следующее списание:
    // не назначено», пустой истории платежей и карточки «Robokassa — скоро». Тарифы — для
    // сравнения, без кнопок «Посмотреть тариф», которые ничего не меняли.
    container.innerHTML = `${returnNote}
      <div class="billing-access">
        <div class="billing-access-main"><span class="billing-access-label">Ваш текущий доступ</span><h2>${accessTitle}</h2><p>${limitNote}</p>${validUntil}<a href="#/upload" class="btn btn-outline">Загрузить накладную</a></div>
        <div class="billing-access-price"><strong>${e(priceRub)} <span>₽</span></strong><span>за использование сервиса</span></div>
      </div>
      <div class="billing-block-heading"><h2>Тарифы после беты</h2><p>Для сравнения — сейчас выбирать ничего не нужно.</p></div>
      ${this.renderCurrencyBar()}
      <div class="billing-plans" id="billing-plans" role="list" aria-label="Будущие тарифы">${this.data.plans.map(plan => `<article role="listitem" class="billing-plan ${plan.id === current ? 'is-selected' : ''}"><div class="billing-plan-heading"><h3>${e(plan.name)}</h3>${plan.id === current ? '<span>Ваш тариф</span>' : ''}</div><p class="billing-plan-price">${e(this.money(plan.monthlyPriceKopecks))}<span> / месяц</span>${this.approxMoney(plan.monthlyPriceKopecks)}</p><p class="billing-plan-quota">${e(new Intl.NumberFormat('ru-RU').format(plan.pagesPerMonth))} страниц в месяц</p><p class="billing-plan-description">${e(plan.description)}</p><ul>${plan.features.map(feature => `<li>${e(feature)}</li>`).join('')}</ul></article>`).join('')}</div>
      <div class="billing-enterprise"><div><h3>Нужен индивидуальный формат?</h3><p>Свой сервер, свои интеграции и условия для большого объёма.</p></div><a class="btn btn-outline" href="mailto:hi@scanflow.ru?subject=ScanFlow%20Enterprise">Обсудить условия</a></div>
      <div class="billing-faq billing-faq--wide"><h2>Об оплате</h2><details><summary>Нужно ли выбирать тариф сейчас?</summary><p>Нет. Во время открытой беты доступ бесплатный.</p></details><details><summary>Будут ли деньги списываться автоматически?</summary><p>Нет. Платная подписка и регулярные списания не подключены.</p></details><details><summary>Где будут платежи и документы?</summary><p>Здесь же, когда запустим оплату: дата, сумма, статус и закрывающие документы.</p></details></div>`;
    container.querySelectorAll('details').forEach((el, i) => { el.open = !!open[i]; });
    const curSel = document.getElementById('billing-currency-select');
    if (curSel && window.SfI18n) {
      curSel.addEventListener('change', () => {
        window.SfI18n.setCurrency(curSel.value);
        this.render();
      });
    }
  },
};
