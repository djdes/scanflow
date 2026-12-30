// Вход в кабинет и в /m/. Не открываем рабочий экран по одному лишь наличию
// ключа. При смене аккаунта отбрасываем и страницу, и ответы старого входа.
const SessionView = {
  leaving: false,

  reveal() {
    if (!this.leaving) document.documentElement.classList.remove('sf-starting');
  },

  leave() {
    this.leaving = true;
    document.documentElement.classList.add('sf-starting');
    const error = document.getElementById('sf-entry-error');
    if (error) error.hidden = true;
  },

  switchAccount(hash) {
    this.leave();
    // Изменение location.hash перед reload запускало роутер ещё в старом кабинете.
    history.replaceState(null, '', location.pathname + hash);
    location.reload();
  },

  // Пустая строка означает гостя. При запрете данных сайта нельзя ни проверить
  // прежний вход, ни сохранить новый, поэтому не запускаем цепочку редиректов.
  readKey(mobile = false) {
    try {
      const key = localStorage.getItem('apiKey');
      // Старый ключ вкладки не должен ожить после выхода в соседней вкладке.
      if (key) sessionStorage.removeItem('apiKey');
      return key || (!mobile && sessionStorage.getItem('apiKey')) || '';
    } catch { return null; }
  },

  watch(app, mobile = false) {
    const sync = () => {
      if (this.leaving) return;
      const key = this.readKey(mobile);
      if (key === null) {
        this.leave();
        const error = document.getElementById('sf-entry-error');
        error.querySelector('p').textContent = 'Для входа разрешите браузеру сохранять данные сайта ScanFlow и повторите попытку.';
        document.getElementById('sf-entry-logout')?.remove();
        document.getElementById('sf-entry-retry').onclick = () => location.reload();
        error.hidden = false;
        return;
      }
      if (key === app.apiKey) return;
      sessionStorage.removeItem('apiKey');
      if (key) this.switchAccount(mobile ? '' : '#/invoices');
      else {
        this.leave();
        location.replace(mobile ? '/m/' : '/?login=1');
      }
    };
    this.sync = sync;
    sync();
    window.addEventListener('storage', event => {
      if (event.key === 'apiKey' || event.key === null) sync();
    });
    // Восстановление вкладки из back/forward cache проходит без DOMContentLoaded.
    window.addEventListener('pagehide', event => {
      if (event.persisted) document.documentElement.classList.add('sf-suspended');
    });
    window.addEventListener('pageshow', event => {
      if (!event.persisted) return;
      sync();
      document.documentElement.classList.remove('sf-suspended');
    });
  },

  // Не держим первый экран из-за необязательного словаря или подсказок.
  async briefly(task, timeout = 1500) {
    let timer;
    try {
      return await Promise.race([task, new Promise(resolve => { timer = setTimeout(resolve, timeout); })]);
    } finally { clearTimeout(timer); }
  },

  async request(app, path, options) {
    const apiKey = app.apiKey;
    const { timeoutMs, ...init } = options;
    const headers = { 'X-API-Key': apiKey, ...init.headers };
    if (init.body && typeof init.body === 'object' && !(init.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(init.body);
    }
    const stale = () => !apiKey || this.leaving || app.apiKey !== apiKey;
    const expired = reason => Object.assign(new Error(reason || 'Вход устарел'), { status: 401 });
    const send = async () => {
      if (stale()) throw expired();
      // Таймер одного запроса профиля не ограничивает время на ввод кода из письма.
      if (timeoutMs && AbortSignal.timeout) init.signal = AbortSignal.timeout(timeoutMs);
      try {
        return await fetch(app.baseUrl + path, { ...init, headers: { ...headers, ...window.UiGuard?.headers() } });
      } catch { throw app.networkError(); }
    };
    let res = await send();
    if (stale()) throw expired();
    const onLogout = () => { if (!stale()) app.logout(); };
    if (await window.UiGuard?.passCheck(res, { apiKey, onLogout })) res = await send();
    let reason = res.status === 401 ? 'Вход устарел. Войдите ещё раз.' : '';
    if (res.status === 403) {
      const body = await res.clone().json().catch(() => null);
      if (body?.code === 'account_blocked' || body?.error_code === 'accountBlocked' || /доступ к аккаунту приостановлен/i.test(body?.error || '')) {
        reason = body.error || 'Войдите ещё раз.';
      }
    }
    if (stale()) throw expired();
    if (reason) {
      // Ответ может прийти до события storage о новом входе в другой вкладке.
      this.sync?.();
      if (!stale()) app.expireSession(reason);
      throw expired(reason);
    }
    return res;
  },
};
