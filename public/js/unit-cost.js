/* global App, Invoices, ViewPosition */
const UnitCost = {
  units: { piece: ['шт.', 'шт.'], label: ['этикетка', 'этикетку'], sheet: ['лист', 'лист'], pair: ['пара', 'пару'] },
  number(value, money = false) {
    const precision = money && value > 0 && value < 1e-8 ? Math.min(20, Math.ceil(-Math.log10(value)) + 3) : 8;
    return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: precision, minimumFractionDigits: money ? 2 : 0 }).format(value);
  },
  price(calculation) { return `${this.number(calculation.unit_price, true)} ₽ за 1 ${this.units[calculation.unit_kind]?.[1] || 'шт.'}`; },
  countUnit(kind, value) {
    const forms = { label: ['этикетка', 'этикетки', 'этикеток'], sheet: ['лист', 'листа', 'листов'], pair: ['пара', 'пары', 'пар'] }[kind];
    const category = new Intl.PluralRules('ru-RU').select(value);
    return forms ? forms[category === 'one' ? 0 : category === 'few' || category === 'other' ? 1 : 2] : 'шт.';
  },
  formula(calculation) {
    return `${this.number(calculation.packages)} × ${this.number(calculation.units_per_pack)} = ${this.number(calculation.total_units)} ${this.countUnit(calculation.unit_kind, calculation.total_units)}; ${this.number(calculation.total, true)} ₽ ÷ ${this.number(calculation.total_units)} = ${this.number(calculation.unit_price, true)} ₽`;
  },
  // В строке товара — только готовый расчёт; «Рассчитать цену за единицу» — в меню строки «⋯».
  rowHtml(invoiceId, item) {
    const state = item.unit_cost;
    if (!state?.basis || !state.calculation) return '';
    const calculation = state.calculation;
    // Одной строкой (2026-11-17): цена за единицу, формула — в подсказке, короткая ссылка.
    return `<div class="unit-cost-row"><strong title="${App.esc(this.formula(calculation))}">${App.esc(this.price(calculation))}</strong><button type="button" class="unit-cost-open" onclick="UnitCost.open(${invoiceId}, ${item.id})" title="${App.esc(this.formula(calculation))}">${state.rule_id ? 'сохранённая формула' : 'проверить и запомнить формулу'}</button></div>`;
  },
  stopFeed() { clearTimeout(this._feedTimer); this._feedRun = (this._feedRun || 0) + 1; },
  isHome() { return ['#/invoices', '#/', ''].includes(location.hash.split('?')[0]); },
  async loadFeed(more = false) {
    const host = document.getElementById('unit-cost-alerts');
    if (!host || !this.isHome()) return;
    clearTimeout(this._feedTimer);
    const run = this._feedRun = (this._feedRun || 0) + 1;
    try {
      const result = await App.apiJson('/unit-cost/suggestions' + (more && this._cursor ? `?cursor=${this._cursor}` : ''));
      if (run !== this._feedRun || !this.isHome()) return;
      this._feed = more ? [...(this._feed || []), ...result.data] : result.data;
      this._cursor = result.next_cursor;
      this._visible = (this._visible || 3) + (more ? 3 : 0);
      const restore = ViewPosition.invoices();
      this.renderFeed();
      restore();
    } catch (error) {
      if (run !== this._feedRun || !this.isHome()) return;
      if (this._feed?.length) {
        const button = host.querySelector('[data-cost-more]');
        if (button) button.disabled = false;
        if (more) App.notify('Не удалось загрузить ещё расчёты', 'error');
        return;
      }
      host.hidden = false;
      host.innerHTML = '<p class="unit-cost-feed-error">Не удалось загрузить расчёты цены за единицу. <button type="button" class="btn btn-outline btn-sm" onclick="UnitCost.loadFeed()">Повторить</button></p>';
    } finally {
      if (run === this._feedRun && this.isHome()) this._feedTimer = setTimeout(() => {
        if (!document.hidden) this.loadFeed(); else this.loadFeedWhenVisible();
      }, 60000);
    }
  },
  loadFeedWhenVisible() {
    this._feedTimer = setTimeout(() => { if (this.isHome()) this.loadFeed(); }, 60000);
  },
  _collapsed() { try { return localStorage.getItem('sf-unit-cost-collapsed') === '1'; } catch { return false; } },
  _setCollapsed(value) { try { localStorage.setItem('sf-unit-cost-collapsed', value ? '1' : '0'); } catch { /* storage unavailable */ } },
  renderFeed() {
    const host = document.getElementById('unit-cost-alerts');
    if (!host) return;
    const rows = this._feed || [];
    host.hidden = rows.length === 0;
    if (!rows.length) { host.innerHTML = ''; return; }
    // Компактный вид (решение владельца 2026-11-17): одна строка на расчёт — товар, поставщик
    // и номер, цена; формула — во всплывающей подсказке. Блок сворачивается, выбор запомнен.
    const collapsed = this._collapsed();
    const visible = rows.slice(0, this._visible || 3);
    const moreLeft = rows.length > (this._visible || 3) || this._cursor;
    host.classList.toggle('is-collapsed', collapsed);
    host.innerHTML = `<div class="unit-cost-feed-heading"><button type="button" class="unit-cost-toggle" data-cost-toggle aria-expanded="${!collapsed}" aria-controls="unit-cost-feed-list"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg><strong>Цена за единицу</strong><span class="unit-cost-count">${rows.length}${this._cursor ? '+' : ''}</span></button><button type="button" class="info-tip" aria-label="Подробнее" data-tip="Рассчитали цену за штуку по названию товара. Проверьте формулу и сохраните её — следующие поставки посчитаются сами">i</button></div><div class="unit-cost-feed-list" id="unit-cost-feed-list"${collapsed ? ' hidden' : ''}>${visible.map(row => `<article class="unit-cost-alert"><a class="unit-cost-position" href="#/invoices/${row.invoice_id}?item=${row.item_id}" title="${App.esc(row.original_name)}">${App.esc(row.original_name)}</a><span class="unit-cost-meta" title="${App.esc(row.supplier || 'Поставщик не указан')}">${App.esc(row.supplier || 'Поставщик не указан')} · № ${App.esc(row.invoice_number || row.invoice_id)}</span><strong class="unit-cost-price" title="${App.esc(this.formula(row.calculation))}${row.rule_id ? ' — по сохранённой формуле' : ' — предложение по названию'}">${App.esc(this.price(row.calculation))}</strong><span class="unit-cost-equation" title="${App.esc(this.formula(row.calculation))}">${App.esc(this.formula(row.calculation))}</span><span class="unit-cost-alert-actions"><button type="button" class="btn btn-outline btn-sm unit-cost-check" data-cost-edit="${row.item_id}">${row.rule_id ? 'Формула' : 'Проверить'}</button><button type="button" class="unit-cost-dismiss" data-cost-dismiss="${row.item_id}" aria-label="Скрыть расчёт «${App.esc(row.original_name)}» с главной" title="Скрыть с главной"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button></span></article>`).join('')}${moreLeft ? '<button type="button" class="unit-cost-more" data-cost-more>Ещё расчёты</button>' : ''}</div><p class="unit-cost-feed-action-error" role="alert" hidden></p>`;
    const toggle = host.querySelector('[data-cost-toggle]');
    if (toggle) toggle.onclick = () => { this._setCollapsed(!this._collapsed()); this.renderFeed(); };
    host.querySelectorAll('[data-cost-edit]').forEach(button => { button.onclick = () => {
      const row = rows.find(item => item.item_id === Number(button.dataset.costEdit));
      if (row) this.open(row.invoice_id, row.item_id);
    }; });
    host.querySelectorAll('[data-cost-dismiss]').forEach(button => { button.onclick = async () => {
      const row = rows.find(item => item.item_id === Number(button.dataset.costDismiss));
      if (!row) return;
      button.disabled = true;
      try {
        await App.apiJson(this.endpoint(row.invoice_id, row.item_id, 'dismiss'), { method: 'POST', body: { expected: row.expected } });
        this._feed = this._feed.filter(item => item.item_id !== row.item_id);
        this.renderFeed();
      } catch (error) {
        const target = host.querySelector('.unit-cost-feed-action-error');
        if (target) { target.textContent = error.message; target.hidden = false; }
      } finally { button.disabled = false; }
    }; });
    const more = host.querySelector('[data-cost-more]');
    if (more) more.onclick = () => {
      if (rows.length > this._visible) { this._visible += 3; this.renderFeed(); }
      else { more.disabled = true; this.loadFeed(true); }
    };
  },
  endpoint(invoice, item, action) { return `/unit-cost/invoices/${invoice}/items/${item}/${action}`; },
  async open(invoiceId, itemId) {
    invoiceId = Number(invoiceId); itemId = Number(itemId);
    if (![invoiceId, itemId].every(id => Number.isSafeInteger(id) && id > 0)) return;
    const returnFocus = document.activeElement;
    let invoice;
    try { invoice = (await App.apiJson(`/invoices/${invoiceId}`)).data; }
    catch (error) { App.notify(error.message, 'error'); return; }
    const item = invoice.items?.find(row => row.id === itemId);
    let state = item?.unit_cost;
    if (!state?.basis) { App.notify('Для расчёта нужны количество упаковок, единица и сумма строки', 'error'); return; }
    document.getElementById('unit-cost-dialog')?.close();
    const dialog = document.createElement('dialog');
    dialog.id = 'unit-cost-dialog';
    dialog.className = 'unit-cost-dialog';
    dialog.setAttribute('aria-labelledby', 'unit-cost-title');
    dialog.innerHTML = `<div class="unit-cost-dialog-heading"><h2 id="unit-cost-title">Цена за единицу</h2><button type="button" class="unit-cost-close" aria-label="Закрыть расчёт">×</button></div><p class="unit-cost-product">${App.esc(item.original_name)}</p><p class="unit-cost-scope">${App.esc(invoice.supplier || 'Поставщик не указан')} · Накладная № ${App.esc(invoice.invoice_number || invoice.id)}</p><div class="unit-cost-inputs"><label>Единиц в одной упаковке<input id="cost-pack-size" type="number" inputmode="numeric" min="1" max="1000000000" step="1" value="${state.calculation?.units_per_pack || ''}" placeholder="Например, 2000"></label><label>Что считаем<select id="cost-unit">${Object.entries(this.units).map(([key, value]) => `<option value="${key}">${App.esc(value[0])}</option>`).join('')}</select></label></div><button type="button" class="btn btn-outline" data-cost-calculate>Рассчитать</button><div class="unit-cost-result" aria-live="polite"></div><p class="unit-cost-explanation">Формула: количество упаковок × единиц в упаковке. Цена единицы = сумма строки ÷ полученное количество. Сумма учитывает НДС так же, как в строке накладной.</p><p class="unit-cost-saved-note"></p><p class="unit-cost-preserve">Это расчёт расходной единицы. В накладной и при отправке в 1С сохраняются учётные количество, цена и сумма.</p><p class="unit-cost-error" role="alert" hidden></p><div class="unit-cost-dialog-actions"><button type="button" class="btn btn-outline" data-cost-forget>Забыть формулу</button><button type="button" class="btn btn-primary" data-cost-remember>Запомнить для этого товара</button></div>`;
    document.body.appendChild(dialog);
    const count = dialog.querySelector('#cost-pack-size'), unit = dialog.querySelector('#cost-unit');
    const calculate = dialog.querySelector('[data-cost-calculate]'), remember = dialog.querySelector('[data-cost-remember]'), forget = dialog.querySelector('[data-cost-forget]');
    const error = dialog.querySelector('.unit-cost-error'), result = dialog.querySelector('.unit-cost-result'), close = dialog.querySelector('.unit-cost-close');
    unit.value = state.calculation?.unit_kind || (/этикет/i.test(item.original_name) ? 'label' : 'piece');
    let busy = false;
    const inputs = () => ({ units_per_pack: count.value === '' ? null : Number(count.value), unit_kind: unit.value });
    const valid = () => Number.isSafeInteger(inputs().units_per_pack) && inputs().units_per_pack >= 1 && inputs().units_per_pack <= 1e9;
    const dirty = () => !state.calculation || inputs().units_per_pack !== state.calculation.units_per_pack || unit.value !== state.calculation.unit_kind;
    const sync = () => {
      count.disabled = unit.disabled = close.disabled = busy;
      calculate.disabled = busy || !valid();
      remember.disabled = busy || !valid() || dirty() || !state.can_remember;
      forget.disabled = busy;
      forget.hidden = !state.rule_id;
      remember.textContent = state.rule_id ? 'Сохранить формулу для товара' : 'Запомнить для этого товара';
    };
    const render = () => {
      const calculation = state.calculation;
      result.innerHTML = calculation ? `<strong>${App.esc(this.price(calculation))}</strong><p>${App.esc(this.formula(calculation))}</p>${calculation.evidence ? `<small>Из названия: ${App.esc(calculation.evidence)}</small>` : ''}` : '<p>Укажите, сколько единиц находится в одной упаковке, и нажмите «Рассчитать».</p>';
      dialog.querySelector('.unit-cost-product').textContent = state.original_name || item.original_name;
      dialog.querySelector('.unit-cost-saved-note').textContent = !state.can_remember ? 'Чтобы запомнить формулу, укажите поставщика в накладной.' : state.rule_id ? 'Формула уже сохранена для этого наименования и поставщика. Количество и сумма берутся из каждой новой накладной.' : 'После подтверждения формула будет применяться к этому наименованию у этого поставщика. Другой размер упаковки требует отдельного подтверждения.';
      sync();
    };
    const act = async action => {
      if (busy) return;
      busy = true; error.hidden = true; sync();
      try {
        const response = await App.apiJson(this.endpoint(invoiceId, itemId, action), { method: 'POST', body: { ...inputs(), expected: state.expected } });
        state = response.data;
        if (action === 'preview') render();
        else {
          dialog.close();
          App.notify(action === 'forget' ? 'Формула отключена для этого товара' : 'Формула сохранена для следующих поставок', 'success');
          if (location.hash.split('?')[0] === `#/invoices/${invoiceId}`) Invoices.showDetail(invoiceId);
          else if (this.isHome()) this.loadFeed();
        }
      } catch (cause) { error.textContent = cause.message || 'Не удалось сохранить формулу'; error.hidden = false; }
      finally { busy = false; sync(); }
    };
    const change = () => {
      error.hidden = true;
      if (dirty()) result.innerHTML = '<p>Параметры изменены. Нажмите «Рассчитать», чтобы проверить новую цену.</p>';
      else render();
      sync();
    };
    count.addEventListener('input', change); unit.addEventListener('change', change);
    count.addEventListener('keydown', event => { if (event.key === 'Enter' && valid()) { event.preventDefault(); act('preview'); } });
    calculate.onclick = () => act('preview'); remember.onclick = () => act('remember'); forget.onclick = () => act('forget');
    close.onclick = () => dialog.close();
    const onNavigate = () => { if (!busy) dialog.close(); };
    window.addEventListener('hashchange', onNavigate);
    dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
    dialog.addEventListener('close', () => {
      window.removeEventListener('hashchange', onNavigate); dialog.remove();
      if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    }, { once: true });
    render(); dialog.showModal(); count.focus();
  },
  focusRequestedRow() {
    const id = Number(new URLSearchParams(location.hash.split('?')[1] || '').get('item'));
    if (!Number.isSafeInteger(id) || id <= 0) return;
    const row = document.querySelector(`#invoice-items-tbody tr[data-item-id="${id}"]`);
    if (!row) return;
    Invoices.switchTab('items');
    row.classList.add('unit-cost-highlight');
    row.scrollIntoView({ block: 'center', behavior: 'instant' });
    row.querySelector('.unit-cost-open')?.focus({ preventScroll: true });
  },
};
