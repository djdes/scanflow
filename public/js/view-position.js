// Снимок делаем перед синхронной отрисовкой, когда ответ уже пришёл.
// Пока запрос в пути, пользователь может прокрутить страницу ещё на несколько экранов.
const ViewPosition = {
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
