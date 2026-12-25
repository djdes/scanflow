/* Защита от копирования на стороне браузера: счётчик настоящих действий
   (только количество, без содержимого), окно подтверждения по коду из письма и
   скрытая ссылка-ловушка. Общий для кабинета (app.js) и приложения /m/.
   Сервер: src/security/antiClone/. */
const UiGuard = {
  events: 0,
  pending: null,
  trapArmed: false,

  listen(target) {
    // isTrusted — только настоящие действия; click — чтобы считались и программы
    // чтения с экрана, не дающие pointer-событий.
    const count = (e) => { if (e.isTrusted) this.events += 1; };
    for (const type of ['pointermove', 'pointerdown', 'touchstart', 'touchmove', 'keydown', 'wheel', 'click']) {
      target.addEventListener(type, count, { capture: true, passive: true });
    }
  },

  // Заголовки вызовов API: navigator.webdriver, число действий с прошлого
  // запроса и отметка «войти как» (админ в чужом кабинете не проверяется).
  headers() {
    const count = Math.min(this.events, 100000);
    this.events = 0;
    const headers = { 'X-UI-Signals': `w=${navigator.webdriver ? 1 : 0};h=${count}` };
    const proof = localStorage.getItem('impersonationProof');
    if (proof) headers['X-Impersonation-Proof'] = proof;
    return headers;
  },

  // true — сервер просил подтверждение и человек ввёл верный код: запрос можно
  // повторить. Одно окно на все ждущие запросы.
  async passCheck(res, options) {
    if (res.status !== 403) return false;
    const info = await res.clone().json().catch(() => null);
    if (!info || info.code !== 'human_check_required') return false;
    if (!this.pending) this.pending = this.dialog(info, options).finally(() => { this.pending = null; });
    return this.pending;
  },

  dialog(info, { apiKey, onLogout }) {
    return new Promise((resolve) => {
      const dialog = document.createElement('dialog');
      dialog.className = 'ui-guard';
      dialog.setAttribute('aria-labelledby', 'ui-guard-title');
      dialog.innerHTML = `
        <form novalidate>
          <h2 id="ui-guard-title">Подтвердите, что это вы</h2>
          <p class="ui-guard-text">Мы заметили необычную активность. Отправляем код…</p>
          <input class="ui-guard-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" aria-label="Код из 6 цифр">
          <p class="ui-guard-error" role="alert" hidden></p>
          <button type="submit" class="ui-guard-submit">Подтвердить</button>
          <button type="button" class="ui-guard-link" data-act="resend">Отправить ещё раз</button>
          <button type="button" class="ui-guard-link" data-act="logout">Выйти</button>
        </form>`;
      const text = dialog.querySelector('.ui-guard-text');
      const input = dialog.querySelector('.ui-guard-code');
      const error = dialog.querySelector('.ui-guard-error');
      const submit = dialog.querySelector('.ui-guard-submit');
      const resend = dialog.querySelector('[data-act="resend"]');
      let done = false;
      let timer = null;

      const finish = (passed) => {
        if (done) return;
        done = true;
        clearInterval(timer);
        dialog.close();
        dialog.remove();
        if (passed) this.reloadImages();
        resolve(passed);
      };
      const showError = (message) => { error.textContent = message || ''; error.hidden = !message; };
      const sentTo = (channel, hint) => {
        text.textContent = channel === 'telegram'
          ? 'Мы заметили необычную активность и отправили код в Telegram.'
          : `Мы заметили необычную активность и отправили код на ${hint}.`;
      };
      const cooldown = (seconds) => {
        clearInterval(timer);
        let left = Math.ceil(seconds);
        const tick = () => {
          resend.disabled = left > 0;
          resend.textContent = left > 0 ? `Отправить ещё раз (${left} с)` : 'Отправить ещё раз';
          if (left-- <= 0) clearInterval(timer);
        };
        tick();
        timer = setInterval(tick, 1000);
      };
      const call = async (path, body) => {
        const res = await fetch(`/api/security${path}`, {
          method: 'POST',
          headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json', ...this.headers() },
          body: JSON.stringify(body || {}),
        });
        if (res.status === 401) { finish(false); onLogout(); return null; }
        return { status: res.status, data: await res.json().catch(() => ({})) };
      };
      const offline = 'Нет связи с сервером. Проверьте интернет и повторите';
      const send = async () => {
        showError('');
        try {
          const reply = await call('/check/send');
          if (!reply) return;
          if (reply.status === 200 && reply.data.required === false) { finish(true); return; }
          if (reply.status === 200) {
            sentTo(reply.data.channel, reply.data.hint);
            cooldown(reply.data.retryAfter || 60);
            return;
          }
          sentTo(info.channel, info.hint);
          showError(reply.data.error || 'Не получилось отправить код. Повторите');
          if (reply.data.retryAfter) cooldown(Math.min(reply.data.retryAfter, 600));
        } catch { showError(offline); }
      };

      dialog.querySelector('form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const code = input.value.replace(/\D/g, '');
        if (code.length !== 6) { showError('Введите 6 цифр кода'); return; }
        submit.disabled = true;
        try {
          const reply = await call('/check/verify', { code });
          if (!reply) return;
          if (reply.status === 200) { finish(true); return; }
          showError(reply.data.error || 'Не получилось проверить код. Повторите');
          input.select();
        } catch { showError(offline); } finally { submit.disabled = false; }
      });
      resend.addEventListener('click', send);
      dialog.querySelector('[data-act="logout"]').addEventListener('click', () => { finish(false); onLogout(); });
      // Без кода работать не получится, поэтому окно не закрывается клавишей Escape.
      dialog.addEventListener('cancel', (e) => e.preventDefault());
      dialog.addEventListener('close', () => { if (!done) dialog.showModal(); });
      document.body.appendChild(dialog);
      dialog.showModal();
      input.focus();
      send();
    });
  },

  // Фото, не загрузившиеся во время проверки, — заново.
  reloadImages() {
    document.querySelectorAll('img').forEach((img) => {
      const source = img.getAttribute('src') || '';
      if (img.complete && !img.naturalWidth && source.startsWith('/api/')) img.setAttribute('src', source);
    });
  },

  // Скрытая ссылка: человек её не увидит и не нажмёт, программа-обходчик — перейдёт.
  async armTrap(apiKey) {
    if (this.trapArmed || !apiKey) return;
    this.trapArmed = true;
    try {
      const res = await fetch('/api/security/check', { headers: { 'X-API-Key': apiKey, ...this.headers() } });
      const data = res.ok ? await res.json() : null;
      if (!data || !data.trapUrl) return;
      const link = document.createElement('a');
      link.href = data.trapUrl;
      link.rel = 'nofollow';
      link.tabIndex = -1;
      link.setAttribute('aria-hidden', 'true');
      link.style.cssText = 'position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden';
      link.textContent = 'export';
      document.body.appendChild(link);
    } catch { /* без ловушки всё работает */ }
  },
};

window.UiGuard = UiGuard;
UiGuard.listen(window);
