/* global App, OnecCatalog, Mappings, ViewPosition */
const Mappings = {
  mode: 'all',
  grouped: [],    // [{ onec_guid, mapped_name, variants: [...] }]
  unmapped: [],   // [{ id, scanned_name, ... }]
  expandedGuid: null,
  _request: 0,

  async load() {
    await OnecCatalog.load();
    this.updateCatalogStatus();
    if (this.mode === 'all') {
      await this.loadGrouped();
    } else if (this.mode === 'unmapped') {
      await this.loadGrouped(); // same endpoint, render differently
    } else {
      this.renderCatalog();
    }
  },

  updateCatalogStatus() {
    const el = document.getElementById('mappings-catalog-status');
    if (!el) return;
    if (OnecCatalog.items.length === 0) {
      el.innerHTML = '<span style="color:#b91c1c">Справочник не выгружен.</span>';
    } else {
      const ts = OnecCatalog.lastSyncedAt ? App.formatDateTime(OnecCatalog.lastSyncedAt) : '';
      el.innerHTML = `Справочник из 1С: <strong>${OnecCatalog.items.length}</strong> товаров${ts ? ` · обновлён ${App.esc(ts)}` : ''}`;
    }
  },

  setMode(mode) {
    this.mode = mode;
    document.getElementById('mappings-mode-all').classList.toggle('active', mode === 'all');
    document.getElementById('mappings-mode-unmapped').classList.toggle('active', mode === 'unmapped');
    document.getElementById('mappings-mode-catalog').classList.toggle('active', mode === 'catalog');
    document.getElementById('mappings-mode-all-pane').style.display = mode === 'all' ? 'block' : 'none';
    document.getElementById('mappings-mode-unmapped-pane').style.display = mode === 'unmapped' ? 'block' : 'none';
    document.getElementById('mappings-mode-catalog-pane').style.display = mode === 'catalog' ? 'block' : 'none';
    this.load();
  },

  async loadGrouped() {
    const request = ++this._request;
    this.renderRejections().catch(() => {});
    this.renderRestore();
    try {
      const { data } = await App.apiJson('/mappings');
      if (request !== this._request) return;
      this.grouped = data.grouped || [];
      this.unmapped = data.unmapped || [];
      if (this.mode === 'catalog') return;
      const grouped = this.mode === 'all';
      const tbody = document.getElementById(grouped ? 'mappings-tbody' : 'unmapped-tbody');
      const restore = ViewPosition.capture(tbody, grouped ? 'data-guid' : 'data-scroll-key');
      if (grouped) this.renderGrouped(document.getElementById('mappings-search')?.value || '');
      else this.renderUnmapped();
      restore();
    } catch (e) {
      if (request !== this._request) return;
      App.notify('Не удалось обновить номенклатуру', 'error');
      console.error('Failed to load mappings', e);
    }
  },

  filter(query) { this.renderGrouped(query); },

  async confirmVariant(id, event) {
    if (event) { event.stopPropagation(); event.preventDefault(); }
    try {
      await App.apiJson(`/mappings/${id}/confirm`, { method: 'POST' });
      App.notify('Правило подтверждено', 'success');
      await this.loadGrouped();
    } catch (e) { App.notify(e.message || 'Не удалось подтвердить', 'error'); }
  },

  // Возврат правил из резервной копии (пакет v2, п.7) — только администратор.
  // Файл готовит src/scripts/restore-mappings-from-dump.ts из SQL-дампа.
  _restorePayload: null,

  renderRestore() {
    const host = document.getElementById('mappings-restore');
    if (!host) return;
    let role = '';
    try { role = localStorage.getItem('adminRole') || ''; } catch { /* приватный режим */ }
    if (role !== 'admin') { host.innerHTML = ''; return; }
    if (host.dataset.ready) return;
    host.dataset.ready = '1';
    host.innerHTML = `
      <details class="card settings-details" style="margin-top:20px">
        <summary><h3 style="display:inline">Вернуть правила из резервной копии</h3></summary>
        <div class="field-hint" style="margin:10px 0 12px">Возвращаются только недостающие правила, чья позиция есть в текущем каталоге 1С. Существующие правила не меняются; обрывки названий, спорные вес/объём и отклонённые («не это») пропускаются. Вернувшиеся правила — неподтверждённые (метка «восстановлено»).</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <label class="file-pick"><input type="file" id="mappings-restore-file" class="file-pick__input" accept=".json,application/json"><span class="btn btn-outline btn-sm" aria-hidden="true">Выбрать файл</span><span class="file-pick__name">Файл не выбран</span></label>
          <button class="btn btn-soft btn-sm" id="mappings-restore-check" disabled>Проверить</button>
          <button class="btn btn-outline btn-sm" id="mappings-restore-apply" disabled>Вернуть</button>
        </div>
        <div id="mappings-restore-result" style="margin-top:12px"></div>
      </details>`;
    const file = document.getElementById('mappings-restore-file');
    const check = document.getElementById('mappings-restore-check');
    const apply = document.getElementById('mappings-restore-apply');
    file.onchange = async () => {
      this._restorePayload = null;
      apply.disabled = true;
      document.getElementById('mappings-restore-result').innerHTML = '';
      const f = file.files && file.files[0];
      if (!f) { check.disabled = true; return; }
      try {
        const parsed = JSON.parse(await f.text());
        const rows = Array.isArray(parsed) ? parsed : parsed.rows;
        if (!Array.isArray(rows)) throw new Error('в файле нет списка rows');
        this._restorePayload = { rows, label: (parsed && parsed.label) || f.name };
        check.disabled = false;
      } catch (e) {
        check.disabled = true;
        App.notify(`Не удалось прочитать файл: ${e.message}`, 'error');
      }
    };
    check.onclick = () => this.runRestore(true);
    apply.onclick = () => this.runRestore(false);
  },

  async runRestore(dryRun) {
    if (!this._restorePayload) return;
    const apply = document.getElementById('mappings-restore-apply');
    const out = document.getElementById('mappings-restore-result');
    if (!dryRun && !window.confirm('Вернуть отмеченные правила? Существующие правила не изменятся.')) return;
    try {
      const { data } = await App.apiJson('/mappings/restore', { method: 'POST', body: { ...this._restorePayload, dry_run: dryRun } });
      const labels = {
        restore: dryRun ? 'вернутся' : 'возвращено', exists: 'уже есть', name_key_taken: 'есть правило для того же товара',
        guid_missing: 'позиции нет в каталоге', identity: 'совпадает с названием в 1С', fragment: 'обрывок названия',
        attrs_conflict: 'спорят вес/объём/жирность', rejected: 'отклонено («не это»)', invalid: 'неполная строка',
      };
      const counts = Object.entries(data.counts).filter(([, n]) => n > 0).map(([k, n]) => `${App.esc(labels[k] || k)}: <b>${n}</b>`).join(' · ');
      const toRestore = data.items.filter(i => i.verdict === 'restore');
      out.innerHTML = `<div style="margin-bottom:8px">${counts || 'Нечего возвращать'}</div>`
        + (toRestore.length ? `<div class="table-container"><table class="data-table"><thead><tr><th>Название из накладной</th><th>Позиция 1С</th></tr></thead><tbody>
          ${toRestore.map(i => `<tr><td>${App.esc(i.scanned_name)}</td><td>${App.esc(i.onec_name || i.onec_guid)}</td></tr>`).join('')}
        </tbody></table></div>` : '');
      apply.disabled = !dryRun || !toRestore.length;
      apply.textContent = dryRun && toRestore.length ? `Вернуть ${toRestore.length}` : 'Вернуть';
      if (!dryRun) {
        App.notify(`Возвращено правил: ${data.counts.restore}`, 'success');
        await this.loadGrouped();
      }
    } catch (e) {
      App.notify(e.message || 'Не удалось', 'error');
    }
  },

  // «Не это» (пакет v2): позиции 1С, отклонённые для товаров. Можно снять.
  async renderRejections() {
    const host = document.getElementById('mappings-rejections');
    if (!host) return;
    let rows = [];
    try { ({ data: rows } = await App.apiJson('/mappings/rejections/list')); } catch { return; }
    if (!rows.length) { host.innerHTML = ''; return; }
    host.innerHTML = `
      <div class="card" style="margin-top:20px">
        <h3 style="margin-bottom:6px">Отклонённые варианты («не это»)</h3>
        <div class="field-hint" style="margin-bottom:12px">Когда вы меняете или очищаете сопоставление, прежняя позиция 1С больше не предлагается для этого товара. Уберите строку, если отклонили по ошибке.</div>
        <div class="table-container"><table class="data-table"><thead><tr><th>Товар из накладной</th><th>Позиция 1С</th><th>Когда</th><th></th></tr></thead><tbody>
          ${rows.map(r => `<tr><td>${App.esc(r.scanned_name || r.name_key)}</td><td class="muted">${App.esc((OnecCatalog.items || []).find(i => i.guid === r.onec_guid)?.name || r.onec_guid)}</td><td>${App.formatDateTime(r.created_at)}</td>
            <td><button class="btn-icon-danger" title="Снять отклонение" onclick="Mappings.removeRejection(${r.id}, event)">&#10005;</button></td></tr>`).join('')}
        </tbody></table></div>
      </div>`;
  },

  async removeRejection(id, event) {
    if (event) { event.stopPropagation(); event.preventDefault(); }
    try {
      await App.apiJson(`/mappings/rejections/${id}`, { method: 'DELETE' });
      await this.renderRejections();
    } catch (e) { App.notify(e.message || 'Не удалось снять', 'error'); }
  },

  renderGrouped(filterQuery = '') {
    const tbody = document.getElementById('mappings-tbody');
    let items = this.grouped;
    if (filterQuery) {
      const q = filterQuery.toLowerCase();
      items = items.filter(g =>
        g.mapped_name.toLowerCase().includes(q) ||
        g.variants.some(v => v.scanned_name.toLowerCase().includes(q))
      );
    }
    if (items.length === 0) {
      tbody.innerHTML = `<tr><td colspan="4"><div class="empty-state">
        <div class="empty-icon">&#128218;</div>
        <div>${filterQuery ? 'Ничего не найдено' : 'Соответствия ещё не добавлены'}</div>
      </div></td></tr>`;
      return;
    }
    const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    tbody.innerHTML = items.map(g => {
      const total = g.variants.reduce((s, v) => s + (v.times_seen || 0), 0);
      const isExpanded = this.expandedGuid === g.onec_guid;
      const shown = isExpanded ? g.variants : g.variants.slice(0, 3);
      const more = g.variants.length - 3;

      const chips = shown.map(v =>
        `<span class="mapping-chip" title="${esc(v.scanned_name)}">${esc(v.scanned_name)}</span>`
      ).join('');
      const moreHtml = !isExpanded && more > 0
        ? `<span class="mapping-chip mapping-chip-more">+${more}</span>`
        : '';

      let expandedRows = '';
      if (isExpanded) {
        expandedRows = g.variants.map(v => {
          // Show pack conversion rule next to the name, if set
          const packLabel = (v.pack_size && v.pack_unit)
            ? `<span class="pack-badge" title="1 ед. = ${v.pack_size} ${esc(v.pack_unit)}">&nbsp;↦ ${v.pack_size} ${esc(v.pack_unit)}</span>`
            : '';
          // Пакет v2: откуда правило и подтверждено ли человеком.
          const SRC = { user: 'вручную', supplier: 'поставщик', import: 'импорт', llm: 'ИИ', fuzzy: 'похожее', restored: 'восстановлено', learned: 'выучено', history: 'история' };
          const srcLabel = v.confirmed_at
            ? '<span class="mapping-src mapping-src-ok" title="Подтверждено человеком — важнее выбора ИИ">✓ подтверждено</span>'
            : `<span class="mapping-src" title="Не подтверждено — ИИ может заменить">${esc(SRC[v.source] || v.source || 'выучено')}</span>`;
          const orphan = v.orphaned_at ? '<span class="mapping-src mapping-src-warn" title="Этой позиции сейчас нет в каталоге 1С">нет в каталоге</span>' : '';
          const confirmBtn = v.confirmed_at ? '' : `<button class="btn-icon" title="Подтвердить правило" onclick="Mappings.confirmVariant(${v.id}, event)">&#10003;</button>`;
          return `
          <tr class="mapping-expanded-row">
            <td></td>
            <td>${esc(v.scanned_name)}${packLabel} ${srcLabel}${orphan}</td>
            <td style="text-align:right">${v.times_seen || 0}×</td>
            <td style="white-space:nowrap">
              ${confirmBtn}
              <button class="btn-icon" title="Редактировать упаковку (кг)" onclick="Mappings.editPack(${v.id}, event)">&#9998;</button>
              <button class="btn-icon-danger" title="Удалить вариант" onclick="Mappings.removeVariant(${v.id}, event)">&#10005;</button>
            </td>
          </tr>
        `;
        }).join('');
        // Add inline "add variant" row
        expandedRows += `
          <tr class="mapping-expanded-row">
            <td></td>
            <td colspan="2">
              <div style="display:flex;gap:8px;align-items:center">
                <input type="text" id="add-variant-${esc(g.onec_guid)}" placeholder="Новый вариант..." style="flex:1;padding:4px 8px;border:1px solid var(--border);border-radius:4px;font-size:0.8125rem"
                       data-guid="${esc(g.onec_guid)}" data-name="${esc(g.mapped_name)}"
                       onclick="event.stopPropagation()"
                       onkeydown="if(event.key==='Enter'){event.stopPropagation();Mappings.addVariant(this.dataset.guid,this.dataset.name)}">
                <button class="btn btn-sm btn-primary" data-guid="${esc(g.onec_guid)}" data-name="${esc(g.mapped_name)}"
                        onclick="event.stopPropagation();Mappings.addVariant(this.dataset.guid,this.dataset.name)">+</button>
              </div>
            </td>
            <td></td>
          </tr>`;
      }

      const variantIds = g.variants.map(v => v.id).join(',');
      return `
        <tr class="clickable" data-guid="${esc(g.onec_guid)}" onclick="Mappings.toggleExpand(this.dataset.guid)">
          <td><strong>${esc(g.mapped_name)}</strong></td>
          <td>${chips}${moreHtml}</td>
          <td style="text-align:right">${total}×</td>
          <td style="white-space:nowrap;text-align:right">
            <button class="btn-icon-danger" title="Удалить группу со всеми вариантами"
                    data-guid="${esc(g.onec_guid)}" data-name="${esc(g.mapped_name)}" data-ids="${variantIds}"
                    onclick="Mappings.removeGroup(this.dataset.guid, this.dataset.name, this.dataset.ids, event)">&#10005;</button>
            <span class="expand-arrow">${isExpanded ? '▼' : '▶'}</span>
          </td>
        </tr>
        ${expandedRows}
      `;
    }).join('');
  },

  toggleExpand(guid) {
    this.expandedGuid = this.expandedGuid === guid ? null : guid;
    this.renderGrouped(document.getElementById('mappings-search')?.value || '');
  },

  _busy: new Set(),
  _withGuard(token, fn) {
    if (this._busy.has(token)) return Promise.resolve(undefined);
    this._busy.add(token);
    return Promise.resolve().then(fn).finally(() => this._busy.delete(token));
  },

  async addVariant(guid, mappedName) {
    return this._withGuard(`add:${guid}`, async () => {
      const input = document.getElementById('add-variant-' + guid);
      if (!input) return;
      const scanned = input.value.trim();
      if (!scanned) { App.notify('Введите название', 'error'); return; }
      try {
        await App.apiJson(`/nomenclature/${encodeURIComponent(guid)}/aliases`, {
          method: 'POST',
          body: { aliases: [scanned] },
        });
        await OnecCatalog.load(true);
        App.notify('Синоним сохранён и подтверждён', 'success');
        this.loadGrouped();
      } catch (e) {
        App.notify('Ошибка: ' + e.message, 'error');
      }
    });
  },

  async removeVariant(id, event) {
    if (event) { event.stopPropagation(); event.preventDefault(); }
    if (!confirm('Удалить этот вариант сопоставления?')) return;
    return this._withGuard(`remove:${id}`, async () => {
      try {
        await App.apiJson(`/mappings/${id}`, { method: 'DELETE' });
        App.notify('Вариант удалён', 'success');
        this.loadGrouped();
      } catch (e) {
        App.notify('Ошибка: ' + e.message, 'error');
      }
    });
  },

  // Delete a whole group: every learned variant that points at this 1C item.
  // Backend has no bulk-delete endpoint, so we fire DELETE /mappings/:id for
  // each variant. Ids come in as a comma-joined string from the row template.
  async removeGroup(guid, mappedName, variantIdsStr, event) {
    if (event) { event.stopPropagation(); event.preventDefault(); }
    const ids = String(variantIdsStr || '').split(',').map(s => parseInt(s, 10)).filter(n => Number.isFinite(n));
    if (ids.length === 0) return;
    const msg = ids.length === 1
      ? `Удалить сопоставление «${mappedName}»?`
      : `Удалить группу «${mappedName}» и все её варианты (${ids.length} шт.)?`;
    if (!confirm(msg)) return;
    return this._withGuard(`removeGroup:${guid}`, async () => {
      let ok = 0;
      const errors = [];
      for (const id of ids) {
        try {
          await App.apiJson(`/mappings/${id}`, { method: 'DELETE' });
          ok++;
        } catch (e) {
          errors.push(`#${id}: ${e.message}`);
        }
      }
      if (errors.length === 0) {
        App.notify(`Удалено: ${ok}`, 'success');
      } else {
        App.notify(`Удалено ${ok} из ${ids.length}. Ошибки: ${errors.join('; ')}`, 'error');
      }
      this.loadGrouped();
    });
  },

  // Edit the pack_size / pack_unit on a single mapping variant.
  // Shows a prompt asking for size in kg. Empty / 0 clears the transform.
  // We only support kg right now per product decision.
  async editPack(id, event) {
    if (event) { event.stopPropagation(); event.preventDefault(); }
    // Find the variant in the currently loaded data so we can show the
    // existing value as the prompt default
    let current = null;
    for (const g of this.grouped) {
      const v = g.variants.find(x => x.id === id);
      if (v) { current = v; break; }
    }
    const currentSize = current?.pack_size ?? '';
    const input = prompt(
      'Размер упаковки в килограммах (для пересчёта "1 шт → N кг"):\n\n'
      + '• Введите число (например, 50)\n'
      + '• Оставьте пустым или 0, чтобы снять правило',
      String(currentSize)
    );
    if (input === null) return; // cancelled

    let pack_size = null;
    let pack_unit = null;
    const trimmed = input.trim().replace(',', '.');
    if (trimmed !== '' && trimmed !== '0') {
      const n = parseFloat(trimmed);
      if (!isFinite(n) || n <= 0) {
        App.notify('Некорректное число', 'error');
        return;
      }
      pack_size = n;
      pack_unit = 'кг';
    }

    try {
      const res = await App.api(`/mappings/${id}`, {
        method: 'PUT',
        body: { pack_size, pack_unit },
      });
      if (res.ok) {
        App.notify(
          pack_size ? `Правило сохранено: 1 ед. = ${pack_size} кг` : 'Правило упаковки снято',
          'success'
        );
        this.loadGrouped();
      } else {
        const data = await res.json();
        App.notify(data.error || 'Ошибка сохранения', 'error');
      }
    } catch (e) {
      App.notify('Ошибка: ' + e.message, 'error');
    }
  },

  renderUnmapped() {
    const tbody = document.getElementById('unmapped-tbody');
    if (this.unmapped.length === 0) {
      tbody.innerHTML = `<tr><td colspan="3"><div class="empty-state">
        <div class="empty-icon">&#9989;</div>
        <div>Все товары сопоставлены!</div>
      </div></td></tr>`;
      return;
    }
    const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    tbody.innerHTML = this.unmapped.map(m => `
      <tr data-scroll-key="${m.id}">
        <td>${esc(m.scanned_name)}</td>
        <td>
          <div class="nom-picker">
            <input type="text" class="nom-picker-input" id="unmap-input-${m.id}"
                   placeholder="Начните вводить..."
                   oninput="Mappings.onUnmapInput(${m.id})"
                   onfocus="Mappings.onUnmapInput(${m.id})"
                   onblur="setTimeout(() => { const dd = document.getElementById('unmap-dd-${m.id}'); if(dd) dd.style.display='none'; }, 150)">
            <div class="nom-picker-dropdown" id="unmap-dd-${m.id}"></div>
          </div>
        </td>
        <td><button class="btn btn-sm btn-danger" onclick="Mappings.removeVariant(${m.id}, event)">Удалить</button></td>
      </tr>
    `).join('');
  },

  onUnmapInput(id) {
    const input = document.getElementById(`unmap-input-${id}`);
    const dd = document.getElementById(`unmap-dd-${id}`);
    if (!input || !dd) return;
    const q = input.value.trim();
    if (!q) { dd.style.display = 'none'; return; }
    const results = OnecCatalog.search(q, 10);
    if (results.length === 0) { dd.style.display = 'none'; return; }
    const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    dd.innerHTML = results.map(r => `
      <div class="nom-picker-option" data-guid="${esc(r.guid)}" data-name="${esc(r.name)}"
           onmousedown="event.preventDefault(); Mappings.pickUnmap(${id}, this.dataset.guid, this.dataset.name)">
        <strong>${esc(r.name)}</strong>
        ${r.unit ? '<span class="nom-unit">' + esc(r.unit) + '</span>' : ''}
      </div>
    `).join('');
    dd.style.display = 'block';
  },

  async pickUnmap(id, guid, name) {
    try {
      const res = await App.api(`/mappings/${id}`, {
        method: 'PUT',
        body: { mapped_name_1c: name, onec_guid: guid },
      });
      if (res.ok) {
        App.notify(`Сопоставлено: ${name}`, 'success');
        this.loadGrouped();
      }
    } catch (e) {
      App.notify('Ошибка: ' + e.message, 'error');
    }
  },

  // --- Add mapping form ---
  showAddForm() {
    document.getElementById('add-mapping-form').style.display = 'block';
    document.getElementById('add-map-scanned').value = '';
    document.getElementById('add-map-nom-input').value = '';
    document.getElementById('add-map-guid').value = '';
    document.getElementById('add-map-scanned').focus();
  },

  hideAddForm() {
    document.getElementById('add-mapping-form').style.display = 'none';
  },

  onAddInput() {
    const input = document.getElementById('add-map-nom-input');
    const dd = document.getElementById('add-map-dd');
    if (!input || !dd) return;
    const q = input.value.trim();
    if (!q) { dd.style.display = 'none'; return; }
    const results = OnecCatalog.search(q, 10);
    if (results.length === 0) { dd.style.display = 'none'; return; }
    const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    dd.innerHTML = results.map(r => `
      <div class="nom-picker-option" data-guid="${esc(r.guid)}" data-name="${esc(r.name)}"
           onmousedown="event.preventDefault(); Mappings.pickAdd(this.dataset.guid, this.dataset.name)">
        <strong>${esc(r.name)}</strong>
        ${r.unit ? '<span class="nom-unit">' + esc(r.unit) + '</span>' : ''}
      </div>
    `).join('');
    dd.style.display = 'block';
  },

  pickAdd(guid, name) {
    document.getElementById('add-map-nom-input').value = name;
    document.getElementById('add-map-guid').value = guid;
    document.getElementById('add-map-dd').style.display = 'none';
  },

  async saveNew() {
    const scanned = document.getElementById('add-map-scanned').value.trim();
    const name = document.getElementById('add-map-nom-input').value.trim();
    const guid = document.getElementById('add-map-guid').value;
    if (!scanned) { App.notify('Введите название из накладной', 'error'); return; }
    if (!name || !guid) { App.notify('Выберите товар 1С', 'error'); return; }
    try {
      const res = await App.api('/mappings', {
        method: 'POST',
        body: { scanned_name: scanned, mapped_name_1c: name, onec_guid: guid },
      });
      if (res.ok) {
        App.notify('Сопоставление добавлено', 'success');
        this.hideAddForm();
        this.loadGrouped();
      } else {
        const data = await res.json();
        App.notify(data.error || 'Ошибка', 'error');
      }
    } catch (e) {
      App.notify('Ошибка: ' + e.message, 'error');
    }
  },

  // --- Catalog tab ---
  filterCatalog(query) { this.renderCatalog(query); },

  async syncFromMcp() {
    const btn = document.getElementById('catalog-sync-mcp-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Синхронизация...'; }
    try {
      const { data } = await App.apiJson('/nomenclature/sync-mcp', { method: 'POST' });
      OnecCatalog.loaded = false;
      await OnecCatalog.load();
      this.updateCatalogStatus();
      this.renderCatalog(document.getElementById('catalog-search')?.value || '');
      App.notify(`Справочник 1С синхронизирован по MCP: ${data.items} товаров, ${data.folders} папок`, 'success');
    } catch (e) {
      App.notify(e.message || 'Не удалось синхронизировать с 1С', 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Синхронизировать с 1С'; }
    }
  },

  renderCatalog(filterQuery = '') {
    const tbody = document.getElementById('catalog-tbody');
    if (!tbody) return;
    // Show sync info
    const syncEl = document.getElementById('catalog-sync-info');
    if (syncEl) {
      const ts = OnecCatalog.lastSyncedAt ? App.formatDateTime(OnecCatalog.lastSyncedAt) : '—';
      syncEl.textContent = `${OnecCatalog.items.length} товаров · Обновлено: ${ts}`;
    }
    let items = OnecCatalog.items || [];
    if (filterQuery) {
      const q = filterQuery.toLowerCase();
      items = items.filter(it =>
        (it.name || '').toLowerCase().includes(q) ||
        (it.full_name || '').toLowerCase().includes(q) ||
        (it.code || '').toLowerCase().includes(q) ||
        (it.aliases || []).some(alias => alias.toLowerCase().includes(q))
      );
    }
    if (items.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6"><div class="empty-state">
        <div class="empty-icon">&#128230;</div>
        <div>${filterQuery ? 'Ничего не найдено' : 'Справочник пуст.'}</div>
      </div></td></tr>`;
      return;
    }
    tbody.innerHTML = items.map((it, i) => {
      const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
      const guidShort = it.guid ? it.guid.substring(0, 8) + '…' : '—';
      return `<tr>
        <td data-label="#">${i + 1}</td>
        <td data-label="Код">${esc(it.code) || '—'}</td>
        <td data-label="Наименование"><strong>${esc(it.name)}</strong><br><button type="button" class="btn btn-outline btn-sm" data-alias-guid="${esc(it.guid)}" onclick="CatalogAliases.open(this.dataset.aliasGuid)">Синонимы · ${(it.aliases || []).length}</button></td>
        <td data-label="Полное">${esc(it.full_name) || '—'}</td>
        <td data-label="Ед.">${esc(it.unit) || '—'}</td>
        <td data-label="GUID"><code style="font-size:0.6875rem" title="${esc(it.guid)}">${guidShort}</code></td>
      </tr>`;
    }).join('');
  },
};
