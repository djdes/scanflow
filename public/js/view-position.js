// Снимок делаем перед синхронной отрисовкой, когда ответ уже пришёл.
// Пока запрос в пути, пользователь может прокрутить страницу ещё на несколько экранов.
const ViewPosition = {
  // В истории может быть несколько посещений одного адреса с разной прокруткой.
  // Снимаем позицию до скрытия текущего раздела. На pagehide менять history
  // уже поздно, поэтому при перезагрузке берём последний снимок этой вкладки.
  start() {
    history.scrollRestoration = 'manual';
    this.positions = new Map();
    this.sequence = Date.now();
    const key = 'sf-return:' + location.pathname;
    try {
      const last = JSON.parse(sessionStorage.getItem(key));
      if (last && last.id === history.state?.sfView && Number.isFinite(last.y)) {
        for (const [id, y] of last.previous || []) {
          if (Number.isSafeInteger(id) && Number.isFinite(y)) this.positions.set(id, y);
        }
        this.positions.set(last.id, last.y);
      }
      sessionStorage.removeItem(key);
    } catch { /* хранилище недоступно */ }
    window.addEventListener('pagehide', () => {
      if (this.entry && history.state?.sfView === this.entry.id) {
        try {
          // После F5 в карточке «Назад» возвращает к прежней записи списка.
          // Храним только номера записей истории и координаты, без адресов и данных.
          const previous = Array.from(this.positions).slice(-32);
          sessionStorage.setItem(key, JSON.stringify({ id: this.entry.id, y: window.scrollY, previous }));
        }
        catch { /* без хранилища работают переходы внутри приложения */ }
      }
    });
  },

  reset() {
    this.positions.clear();
    this.entry = null;
  },

  enter(render, defaultY = 0, entryState) {
    if (this.entry) this.positions.set(this.entry.id, window.scrollY);
    const state = history.state;
    const id = state?.sfView || ++this.sequence;
    if (!state?.sfView) history.replaceState({ ...state, ...entryState, sfView: id }, '');
    const entry = this.entry = { id };
    const y = this.positions.get(id) ?? defaultY;
    const ready = render();
    if (y == null) return ready;

    // У повторно открытого раздела таблица обычно уже есть в DOM. Если пока
    // виден только короткий скелетон, ждём данные именно этого перехода.
    const defer = y > 0 && ready?.then && y + window.innerHeight > document.documentElement.scrollHeight;
    window.scrollTo(0, defer ? 0 : y);
    if (!defer) return ready;
    entry.restoring = ready.then(() => {
      if (this.entry === entry && window.scrollY === 0) window.scrollTo(0, y);
    });
    return entry.restoring;
  },

  invoices() {
    return this.capture(document.getElementById('invoices-tbody'), 'data-invoice-id');
  },

  capture(root, key = 'data-scroll-key') {
    if (!root || !root.getClientRects().length) return () => {};
    const selector = root.tagName === 'TBODY' ? ':scope > tr' : '';
    const scrollers = '.table-wrap, .table-container, .tr-table-wrap';
    const offsets = Array.from(root.querySelectorAll(scrollers), el => [el.scrollLeft, el.scrollTop]);
    const visible = [];
    if (window.scrollY > 0) {
      for (const row of root.querySelectorAll(`${selector}[${key}]`)) {
        const { top, bottom } = row.getBoundingClientRect();
        if (top >= window.innerHeight) break;
        if (bottom > 0 && bottom > top) visible.push([row.getAttribute(key), top]);
        // Запасные строки на случай удаления первой или смены её статуса.
        if (visible.length === 3) break;
      }
    }
    return () => {
      if (offsets.length) root.querySelectorAll(scrollers).forEach((el, i) => {
        if (!offsets[i]) return;
        [el.scrollLeft, el.scrollTop] = offsets[i];
      });
      for (const [id, top] of visible) {
        const row = root.querySelector(`${selector}[${key}="${CSS.escape(id)}"]`);
        if (!row) continue;
        // Учитываем и встроенную в браузер коррекцию прокрутки.
        const delta = row.getBoundingClientRect().top - top;
        if (Math.abs(delta) >= 1) window.scrollBy(0, delta);
        break;
      }
    };
  },
};
