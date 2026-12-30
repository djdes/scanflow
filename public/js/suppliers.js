/* global App, SberModal, ViewPosition */
const Suppliers = {
  state: { items: [], q: '', _searchTimer: null },
  // Карточка, для которой открыто окно «Объединить с…».
  _mergeSource: null,
  _request: 0,

  async load() {
    this.bindUi();
    await this.refresh();
  },

  bindUi() {
    const search = document.getElementById('suppliers-search');
    if (search) {
      search.value = this.state.q;
      search.oninput = () => {
        clearTimeout(this.state._searchTimer);
        this.state._searchTimer = setTimeout(() => {
          this.state.q = search.value;
          this.refresh();
        }, 250);
      };
    }
    const addBtn = document.getElementById('supplier-add-btn');
    if (addBtn) addBtn.onclick = () => SberModal.open({}, async (data) => Suppliers.create(data));
    this._bindExtractPanel();
  },

  _bindExtractPanel() {
    const openBtn = document.getElementById('supplier-extract-btn');
    const panel = document.getElementById('supplier-extract-panel');
    const closeBtn = document.getElementById('supplier-extract-close');
    const input = document.getElementById('supplier-extract-input');
    const pickLink = document.getElementById('supplier-extract-pick');
    const dropzone = document.getElementById('supplier-extract-dropzone');
    if (!openBtn || !panel || !input) return;

    openBtn.onclick = () => { panel.style.display = 'block'; };
    closeBtn.onclick = () => { panel.style.display = 'none'; };
    pickLink.onclick = (e) => { e.preventDefault(); input.click(); };
    dropzone.onclick = () => input.click();

    input.onchange = (e) => this._handleFiles(Array.from(e.target.files || []));
    dropzone.ondragover = (e) => { e.preventDefault(); dropzone.classList.add('is-dragover'); };
    dropzone.ondragleave = () => dropzone.classList.remove('is-dragover');
    dropzone.ondrop = (e) => {
      e.preventDefault();
      dropzone.classList.remove('is-dragover');
      this._handleFiles(Array.from(e.dataTransfer.files || []));
    };
  },

  async _handleFiles(files) {
    if (!files.length) return;
    const queue = document.getElementById('supplier-extract-queue');
    // Upload sequentially (sync claude_api mode for 5+ photos risks rate limit);
    // dispatcher jobs poll in the background so multiple recognise in parallel.
    for (const file of files) {
      const card = this._addQueueCard(queue, file.name);
      await this._processFile(file, card);
    }
  },

  // Upload + (async) poll one file into `card`. Reused by the "Повторить" button,
  // so it always resets the card to the working state first. Keeps a reference to
  // the original File so a failed card can re-upload it.
  async _processFile(file, card) {
    card.className = 'extract-card is-working';
    card.innerHTML = `<div class="extract-card__head">
      <span class="extract-card__name">${App.esc(file.name)}</span>
      <span class="muted" style="white-space:nowrap"><span class="spinner-dot"></span>распознаю…</span>
    </div>`;
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await App.api('/suppliers/extract-from-photo', { method: 'POST', body: fd });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(this._friendlyError(payload.error, res.status));
      if (payload.jobId) {
        // Dispatcher mode — async. Show progress and poll for the result.
        this._setQueueCardProcessing(card, file.name);
        this._pollExtractStatus(payload.jobId, card, file);
      } else {
        this._renderExtractedCard(card, file.name, payload.extracted || {});
      }
    } catch (err) {
      this._renderFailedCard(card, file, err.message);
    }
  },

  // Map cryptic transient failures to a clear, actionable RU message.
  _friendlyError(serverMsg, status) {
    if (status === 502 || status === 503 || /unreachable|ProjectsFlow|502|503/i.test(serverMsg || '')) {
      return 'Сервис распознавания временно недоступен — нажмите «Повторить».';
    }
    return serverMsg || App.httpErrorText(status);
  },

  _setQueueCardProcessing(card, fileName) {
    card.classList.add('is-working');
    card.innerHTML = `<div class="extract-card__head">
      <span class="extract-card__name">${App.esc(fileName)}</span>
      <span class="muted" style="white-space:nowrap"><span class="spinner-dot"></span>распознаётся…</span>
    </div>
    <p class="muted" style="margin:6px 0 0">Через диспетчер — это может занять несколько минут.</p>`;
  },

  // Poll extract-status until the dispatcher answers. ~5s interval, ~16 min cap
  // (the server marks jobs stale → error after 15 min, so this rarely hits MAX).
  async _pollExtractStatus(jobId, card, file) {
    const POLL_MS = 5000;
    const MAX = 200;
    for (let i = 0; i < MAX; i++) {
      await new Promise(r => setTimeout(r, POLL_MS));
      let data;
      try {
        const res = await fetch(App.baseUrl + `/suppliers/extract-status/${jobId}`, { headers: { 'X-API-Key': App.apiKey, ...window.UiGuard?.headers() } });
        data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || App.httpErrorText(res.status));
      } catch (err) {
        this._renderFailedCard(card, file, err.message);
        return;
      }
      if (data.status === 'done') { this._renderExtractedCard(card, file.name, data.extracted || {}); return; }
      if (data.status === 'error') { this._renderFailedCard(card, file, data.error || 'не распознано'); return; }
    }
    this._renderFailedCard(card, file, 'таймаут распознавания');
  },

  _addQueueCard(queue, fileName) {
    const card = document.createElement('div');
    card.className = 'extract-card is-working';
    card.innerHTML = `<div class="extract-card__head">
      <span class="extract-card__name">${App.esc(fileName)}</span>
      <span class="muted" style="white-space:nowrap"><span class="spinner-dot"></span>распознаю…</span>
    </div>`;
    queue.appendChild(card);
    return card;
  },

  _renderFailedCard(card, file, errMsg) {
    card.classList.remove('is-working');
    card.innerHTML = `
      <div class="extract-card__head">
        <span class="extract-card__name">${App.esc(file.name)}</span>
        <div style="display:flex;gap:8px;align-items:center">
          <button class="btn btn-soft btn-sm" data-action="retry">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 2v6h6"></path><path d="M3.51 15a9 9 0 1 0 2.13-9.36L3 8"></path></svg>
            Повторить
          </button>
          <button class="icon-btn" data-action="dismiss" aria-label="Убрать">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
          </button>
        </div>
      </div>
      <p style="margin:6px 0 0;color:var(--error);font-size:0.8125rem">⚠ ${App.esc(errMsg)}</p>`;
    card.querySelector('[data-action=dismiss]').onclick = () => card.remove();
    card.querySelector('[data-action=retry]').onclick = () => this._processFile(file, card);
  },

  _renderExtractedCard(card, fileName, ex) {
    const fields = [
      { key: 'inn',               label: 'ИНН',           ph: '10 или 12 цифр' },
      { key: 'name',              label: 'Название',      ph: '' },
      { key: 'kpp',               label: 'КПП',           ph: '9 цифр' },
      { key: 'bank_bic',          label: 'БИК',           ph: '9 цифр' },
      { key: 'account',           label: 'Счёт',          ph: '20 цифр' },
      { key: 'bank_corr_account', label: 'Корсчёт',       ph: '20 цифр' },
      { key: 'bank_name',         label: 'Название банка', ph: '' },
      { key: 'address',           label: 'Адрес',         ph: '' },
    ];
    const rows = fields.map(f => `
      <label class="extract-field">
        <span>${f.label}</span>
        <input type="text" data-key="${f.key}" value="${App.esc(ex[f.key] || '')}" placeholder="${f.ph}">
      </label>
    `).join('');
    card.classList.remove('is-working');
    card.innerHTML = `
      <div class="extract-card__head" style="margin-bottom:10px">
        <span class="extract-card__name">✓ ${App.esc(fileName)}</span>
        <button class="btn btn-outline btn-sm" data-action="skip">Пропустить</button>
      </div>
      <div>${rows}</div>
      <div style="margin-top:12px;display:flex;gap:10px;align-items:center">
        <button class="btn btn-primary btn-sm" data-action="save">Сохранить поставщика</button>
        <span class="card-status muted"></span>
      </div>`;
    const status = card.querySelector('.card-status');
    card.querySelector('[data-action=skip]').onclick = () => card.remove();
    card.querySelector('[data-action=save]').onclick = async () => {
      const payload = {};
      card.querySelectorAll('input[data-key]').forEach(i => {
        const v = i.value.trim();
        if (v) payload[i.dataset.key] = v;
      });
      status.textContent = 'Сохраняю…';
      try {
        // Pass the object (not a pre-stringified string): App.api only sets
        // Content-Type: application/json when body is an object — a string body
        // goes out untyped, express.json() skips it, and the route 500s with an
        // HTML page that res.json() can't parse.
        const { mode } = await App.apiJson('/suppliers/merge', { method: 'POST', body: payload });
        status.textContent = mode === 'created' ? '✓ Создан' : mode === 'merged' ? '✓ Пустые поля дозаполнены' : '✓ Без изменений (уже полный)';
        status.style.color = '#0d9f6e';
        await this.refresh();
        setTimeout(() => card.remove(), 1500);
      } catch (err) {
        status.textContent = '✗ ' + err.message;
        status.style.color = '#c62828';
      }
    };
  },

  async refresh() {
    const request = ++this._request;
    const wrap = document.getElementById('suppliers-table-wrap');
    if (!this._loaded) wrap.innerHTML = '<p class="muted" role="status">Загружаем поставщиков…</p>';
    const params = new URLSearchParams();
    if (this.state.q) params.set('q', this.state.q);
    try {
      const { suppliers } = await App.apiJson('/suppliers?' + params);
      if (request !== this._request) return;
      const restore = ViewPosition.capture(wrap);
      this.state.items = suppliers;
      this.render();
      this._loaded = true;
      restore();
    } catch (e) {
      if (request !== this._request || e.status === 401) return;
      if (!this._loaded) {
        wrap.innerHTML = '<div class="empty-state" role="alert">Не удалось загрузить поставщиков. <button type="button" class="btn btn-outline btn-sm">Повторить</button></div>';
        wrap.querySelector('button').onclick = () => this.refresh();
      } else if (wrap.getClientRects().length) {
        App.notify('Не удалось обновить поставщиков: ' + e.message, 'error');
      }
    }
  },

  render() {
    const wrap = document.getElementById('suppliers-table-wrap');
    if (!wrap) return;
    if (this.state.items.length === 0) {
      // При активном поиске пустой список — это «не нашлось», а не «справочник пуст».
      wrap.innerHTML = this.state.q
        ? `<p class="muted">По запросу «${App.esc(this.state.q)}» поставщиков не найдено. Проверьте ИНН или название.</p>`
        : '<p class="muted">Поставщики пока не добавлены. Нажмите «+ Добавить поставщика».</p>';
      return;
    }
    // «Объединить с…» имеет смысл, только когда в списке есть вторая карточка.
    const canMerge = this.state.items.length > 1;
    const rows = this.state.items.map(s => `
      <tr data-scroll-key="${App.esc(s.inn)}">
        <td data-label="ИНН / КПП"><div class="sup-cell">${App.esc(s.inn)}${s.inn_valid === false ? ` ${this._badInnBadge()}` : ''}${s.kpp ? `<div class="sup-sub">КПП ${App.esc(s.kpp)}</div>` : ''}</div></td>
        <td data-label="Название" class="sup-name">${App.esc(s.name)}</td>
        <td data-label="Счёт / БИК"><div class="sup-cell"><span class="sup-num">${App.esc(s.account || '—')}</span><div class="sup-sub">БИК ${App.esc(s.bank_bic || '—')}</div></div></td>
        <td data-label="Проверен">${s.verified ? '<span class="badge badge-ok" style="padding:2px 8px">✓</span>' : '<span class="badge badge-warn" style="padding:2px 8px">!</span>'}</td>
        <td data-label="Последний платёж">${App.esc(this._shortDate(s.last_used_at) || '—')}</td>
        <td class="cell-action">
          <button class="btn btn-outline btn-sm" data-inn="${App.esc(s.inn)}" onclick="Suppliers.edit(this.dataset.inn)" aria-label="Изменить реквизиты ${App.esc(s.name)}">Изменить</button>
          <button type="button" class="btn-icon-gear" aria-haspopup="menu" aria-label="Другие действия с поставщиком ${App.esc(s.name)}" title="Другие действия" data-inn="${App.esc(s.inn)}" onclick="Suppliers.openRowMenu(this.dataset.inn, ${canMerge ? 1 : 0}, this)">•••</button>
        </td>
      </tr>
    `).join('');
    wrap.innerHTML = `
      <div class="table-wrap">
        <table class="cards-mobile suppliers-table">
          <thead><tr><th>ИНН / КПП</th><th>Название</th><th>Счёт / БИК</th><th>Проверен</th><th>Последний платёж</th><th></th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  },

  async edit(inn) {
    const res = await App.api('/suppliers/' + encodeURIComponent(inn));
    const { supplier } = await res.json();
    SberModal.open(supplier, async (data) => Suppliers.update(inn, data));
  },

  async create(data) {
    const res = await App.api('/suppliers', {
      method: 'POST',
      body: JSON.stringify(data),
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res.ok) {
      App.notify((await res.json()).error || 'Ошибка', 'error');
      return false;
    }
    App.notify('Поставщик добавлен', 'success');
    this.refresh();
    return true;
  },

  async update(inn, data) {
    const res = await App.api('/suppliers/' + encodeURIComponent(inn), {
      method: 'PATCH',
      body: JSON.stringify(data),
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res.ok) {
      App.notify((await res.json()).error || 'Ошибка', 'error');
      return false;
    }
    App.notify('Изменения сохранены', 'success');
    this.refresh();
    return true;
  },

  async remove(inn) {
    if (!confirm(`Удалить поставщика ${inn}?`)) return;
    await App.api('/suppliers/' + encodeURIComponent(inn), { method: 'DELETE' });
    this.refresh();
  },

  // Контрольная сумма ИНН не сходится — почти всегда опечатка распознавания
  // (7724357632 → 7724357832). Такую карточку сливают с верной.
  // «2026-11-17 04:03:16» из базы → «17.11.2026»: раньше в колонке «Использован» стояла
  // строка базы целиком, и она одна раздвигала таблицу.
  _shortDate(v) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || ''));
    return m ? `${m[3]}.${m[2]}.${m[1]}` : '';
  },

  _badInnBadge() {
    return '<span class="badge badge-error" style="padding:2px 8px" title="Контрольная сумма ИНН не сходится — вероятно, опечатка при распознавании. Объедините карточку с верной.">ИНН с ошибкой</span>';
  },

  // Название без ОПФ, кавычек, регистра и пробелов — чтобы двойники
  // «ООО "Вкусный мир ТК"» и «Вкусный Мир ТК» встали в списке первыми. Грубее
  // серверного supplierCoreName, но для подсказки хватает.
  _nameKey(name) {
    return String(name || '').toLowerCase().replace(/ё/g, 'е')
      .replace(/(^|[^a-zа-я0-9])(ооо|ао|пао|зао|оао|ип)(?=[^a-zа-я0-9]|$)/g, '$1')
      .replace(/[^a-zа-я0-9]+/g, '');
  },

  _ensureMergeModal() {
    let modal = document.getElementById('supplier-merge-modal');
    if (modal) return modal;
    modal = document.createElement('div');
    modal.id = 'supplier-merge-modal';
    modal.className = 'modal-backdrop';
    modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);display:none;align-items:center;justify-content:center;z-index:9999;padding:16px';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'supplier-merge-title');
    modal.innerHTML = `
      <div class="modal-card card" style="max-width:560px;width:100%;max-height:90vh;overflow:auto;margin:0">
        <h3 id="supplier-merge-title" style="margin-bottom:10px">Объединить карточку</h3>
        <div id="supplier-merge-source" style="font-size:0.875rem;margin-bottom:12px"></div>
        <label style="display:flex;flex-direction:column;gap:4px;margin:0 0 12px">
          <span style="font-size:0.75rem;color:var(--text-secondary)">С какой карточкой объединить (она останется)</span>
          <select id="supplier-merge-target"></select>
        </label>
        <ul style="margin:0 0 14px 18px;padding:0;font-size:0.8125rem;color:var(--text-secondary);line-height:1.5">
          <li>накладные этой карточки перейдут к выбранной — с её ИНН и названием; что было на фото, в накладной сохранится;</li>
          <li>выученные правила поставщика (сопоставления позиций, исправления распознавания) перенесутся;</li>
          <li>эта карточка будет удалена.</li>
        </ul>
        <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap">
          <button type="button" class="btn btn-ghost" id="supplier-merge-cancel">Отмена</button>
          <button type="button" class="btn btn-primary" id="supplier-merge-submit">Объединить…</button>
        </div>
      </div>`;
    document.body.appendChild(modal);
    modal.querySelector('#supplier-merge-cancel').onclick = () => this.closeMerge();
    modal.querySelector('#supplier-merge-submit').onclick = (e) => this._submitMerge(e.currentTarget);
    modal.addEventListener('click', (e) => { if (e.target === modal) this.closeMerge(); });
    modal.addEventListener('keydown', (e) => { if (e.key === 'Escape') this.closeMerge(); });
    return modal;
  },

  // Одна кнопка «Изменить» и меню «•••» (2026-11-17): раньше в строке стояли три кнопки,
  // «Объединить с…» обрезалось, а красная корзина кричала в каждой строке.
  openRowMenu(inn, canMerge, anchor) {
    if (typeof InvoiceCard === 'undefined') return;
    const items = canMerge ? [{ label: 'Объединить с другой карточкой…', onClick: () => this.openMerge(inn) }, null] : [];
    items.push({ label: 'Удалить поставщика', danger: true, onClick: () => this.remove(inn) });
    InvoiceCard.openMenu(anchor, items, 'Действия с поставщиком');
  },

  // «Объединить с…»: выбор второй карточки из текущего списка. Цель должна
  // иметь верный ИНН (сервер это проверяет) — карточки с битым ИНН в списке
  // видны, но выбрать их нельзя.
  openMerge(inn) {
    const source = this.state.items.find(s => s.inn === inn);
    if (!source) return;
    const others = this.state.items.filter(s => s.inn !== inn);
    if (!others.length) {
      App.notify('В списке нет других карточек — очистите поиск', 'info');
      return;
    }
    this._mergeSource = source;
    const modal = this._ensureMergeModal();
    modal.querySelector('#supplier-merge-source').innerHTML =
      `Карточка <b>${App.esc(source.name)}</b>, ИНН ${App.esc(source.inn)}${source.inn_valid === false ? ` ${this._badInnBadge()}` : ''}`;

    const key = this._nameKey(source.name);
    const isTwin = (s) => this._nameKey(s.name) === key;
    const sorted = others.slice().sort((a, b) =>
      (Number(isTwin(b)) - Number(isTwin(a))) || String(a.name).localeCompare(String(b.name), 'ru'));
    // Двойник с тем же названием и верным ИНН — самый частый случай, выбираем его сразу.
    const twin = sorted.find(s => s.inn_valid !== false && isTwin(s));
    const sel = modal.querySelector('#supplier-merge-target');
    sel.innerHTML = '<option value="">— выберите карточку —</option>' + sorted.map(s => {
      const bad = s.inn_valid === false;
      return `<option value="${App.esc(s.inn)}"${bad ? ' disabled' : ''}${twin && s.inn === twin.inn ? ' selected' : ''}>`
        + `${App.esc(s.name)} — ИНН ${App.esc(s.inn)}${bad ? ' (ИНН не проходит проверку)' : ''}</option>`;
    }).join('');
    modal.style.display = 'flex';
    sel.focus();
  },

  closeMerge() {
    const m = document.getElementById('supplier-merge-modal');
    if (m) m.style.display = 'none';
    this._mergeSource = null;
  },

  async _submitMerge(btn) {
    const source = this._mergeSource;
    if (!source) return;
    const targetInn = document.getElementById('supplier-merge-target').value;
    if (!targetInn) {
      App.notify('Выберите карточку, которая останется', 'error');
      return;
    }
    const target = this.state.items.find(s => s.inn === targetInn);
    const targetName = target ? target.name : targetInn;
    const ok = confirm(
      `Объединить «${source.name}» (ИНН ${source.inn}) с «${targetName}» (ИНН ${targetInn})?\n\n`
      + `• Все накладные с ИНН ${source.inn} перейдут к «${targetName}», ИНН ${targetInn}. ИНН и название с фото сохранятся в накладной.\n`
      + `• Правила поставщика (сопоставления позиций, исправления распознавания) перенесутся; те, что у «${targetName}» уже есть, останутся как были.\n`
      + `• Карточка ИНН ${source.inn} будет удалена.\n\n`
      + 'Отменить объединение кнопкой нельзя.',
    );
    if (!ok) return;
    await App.withBusyButton(btn, async () => {
      try {
        const r = await App.apiJson(
          `/suppliers/${encodeURIComponent(source.inn)}/merge-into/${encodeURIComponent(targetInn)}`,
          { method: 'POST' },
        );
        App.notify(`Карточки объединены: накладных перенесено ${r.moved_invoices}, правил — ${r.moved_rules}`, 'success');
        this.closeMerge();
        await this.refresh();
      } catch (err) {
        App.notify(err.message || 'Не удалось объединить карточки', 'error');
      }
    });
  },
};

window.Suppliers = Suppliers;
