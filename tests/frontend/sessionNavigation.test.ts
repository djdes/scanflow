import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const js = (file: string) => readFileSync('public/js/' + file + '.js', 'utf8');

function storage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  };
}

function fixture(hash = '#/invoices', storageBlocked = false) {
  const classes = new Set(['sf-starting']);
  const root = { scrollHeight: 4000, classList: { add: (s: string) => classes.add(s), remove: (s: string) => classes.delete(s) } };
  const elements: Record<string, any> = {
    app: { style: {} }, 'sf-entry-error': { hidden: true, querySelector: () => ({}) }, 'sf-entry-retry': {},
  };
  const document = {
    documentElement: root, getElementById: (id: string) => elements[id],
    querySelector: () => null, addEventListener: vi.fn(),
  };
  const location = { hash, pathname: '/app.html', replace: vi.fn(), reload: vi.fn() };
  const history = {
    state: { m: 2 } as Record<string, number>,
    replaceState(state: Record<string, number>, _: string, url?: string) {
      this.state = state;
      if (url) location.hash = url;
    },
  };
  const listeners: Record<string, (event: any) => void> = {};
  const window = {
    location, scrollY: 0, innerHeight: 800, scrollTo: (_x: number, y: number) => { window.scrollY = y; },
    addEventListener: (name: string, handler: (event: any) => void) => { listeners[name] = handler; },
    UiGuard: { headers: () => ({ 'X-Test': 'guard' }), passCheck: vi.fn().mockResolvedValue(false), armTrap: vi.fn() },
  };
  const localStorage = storage(), sessionStorage = storage();
  localStorage.setItem('apiKey', 'current');
  if (storageBlocked) localStorage.getItem = () => { throw new Error('Storage disabled'); };
  const fetch = vi.fn();
  const { App, SessionView, ViewPosition } = runInNewContext(
    [js('session-view'), js('view-position'), js('app'), js('onboarding'), '({ App, SessionView, ViewPosition });'].join('\n'),
    { document, window, location, history, localStorage, sessionStorage, fetch, setTimeout, clearTimeout, AbortSignal, URLSearchParams, FormData },
  );
  App.renderRoute = vi.fn();
  return { App, SessionView, ViewPosition, location, history, window, classes, elements, listeners, fetch, localStorage, sessionStorage, root };
}

describe('первый экран кабинета', () => {
  it('обрабатывает выход во время загрузки скриптов без повторного перенаправления гостя', () => {
    const f = fixture('#/invoices/42');
    f.App.apiKey = '';
    f.localStorage.removeItem('apiKey');
    Object.assign(f.window, { sfOpeningLogin: true });
    f.App.init();
    expect(f.location.replace).not.toHaveBeenCalled();
    Object.assign(f.window, { sfOpeningLogin: false });
    f.App.init();
    expect(f.location.replace.mock.calls).toEqual([['/?login=1']]);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it('при запрете хранилища объясняет причину и не зацикливает переход на вход', async () => {
    const f = fixture('#/invoices/42', true);
    await f.App.init();
    expect(f.elements['sf-entry-error'].hidden).toBe(false);
    expect(f.location.replace).not.toHaveBeenCalled();
    expect(f.location.reload).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
    f.elements['sf-entry-retry'].onclick();
    expect(f.location.reload).toHaveBeenCalledOnce();
  });

  it('до проверки профиля и выбора мастера накладные не появляются', async () => {
    const f = fixture();
    let provideStats!: (value: Response) => void;
    f.fetch.mockResolvedValueOnce(Response.json({ data: { locale: 'ru' } }))
      .mockReturnValueOnce(new Promise(resolve => { provideStats = resolve; }));
    const starting = f.App.init();
    await vi.waitFor(() => expect(f.fetch).toHaveBeenCalledTimes(2));
    expect(f.App.renderRoute).not.toHaveBeenCalled();
    expect(f.classes.has('sf-starting')).toBe(true);
    provideStats(Response.json({ data: { total: 0 } }));
    await starting;
    expect(f.App.renderRoute.mock.calls).toEqual([['#/onboarding', { data: { locale: 'ru' } }]]);
    expect(f.classes.has('sf-starting')).toBe(false);
  });

  it('ошибка статистики не открывает мастер, а поздний ответ не меняет выбранный адрес', async () => {
    for (const later of [false, true]) {
      const f = fixture();
      f.fetch.mockResolvedValueOnce(Response.json({ data: {} })).mockImplementationOnce(async () => {
        if (later) f.location.hash = '#/suppliers';
        return later ? Response.json({ data: { total: 0 } }) : new Response(null, { status: 503 });
      });
      await f.App.init();
      expect(f.App.renderRoute.mock.calls).toEqual([[later ? '#/suppliers' : '#/invoices', { data: {} }]]);
    }
  });

  it('временный сбой оставляет вход и позволяет повторить запрос на месте', async () => {
    const f = fixture('#/invoices/42');
    f.fetch.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json({ data: {} }));
    await f.App.init();
    expect(f.elements['sf-entry-error'].hidden).toBe(false);
    expect(f.App.renderRoute).not.toHaveBeenCalled();
    expect(f.localStorage.getItem('apiKey')).toBe('current');
    await f.elements['sf-entry-retry'].onclick();
    expect(f.App.renderRoute.mock.calls).toEqual([['#/invoices/42', { data: {} }]]);
    expect(f.location.reload).not.toHaveBeenCalled();
  });

  it('истекший вход ведёт на форму один раз и сохраняет ссылку с номером строки только во фрагменте', async () => {
    const f = fixture('#/invoices/42?item=7');
    f.fetch.mockImplementation(async () => new Response(null, { status: 401 }));
    await Promise.allSettled([f.App.api('/profile'), f.App.api('/invoices')]);
    expect(f.location.replace).toHaveBeenCalledOnce();
    const url = new URL(f.location.replace.mock.calls[0][0], 'https://test.invalid');
    expect(url.searchParams.get('login')).toBe('1');
    expect(url.search).not.toContain('42');
    expect(url.hash).toBe('#/invoices/42?item=7');
    expect(f.localStorage.getItem('apiKey')).toBeNull();
  });

  it('явный выход не передаёт следующему пользователю маршрут к документу', () => {
    const f = fixture('#/invoices/42');
    f.App.logout();
    expect(f.location.replace).toHaveBeenCalledWith('/?login=1');
  });

  it('различает ограничение раздела, блокировку аккаунта и повтор после подтверждения', async () => {
    const f = fixture();
    f.fetch.mockResolvedValueOnce(Response.json({ error: 'Доступно только администратору' }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ code: 'account_blocked', error: 'Blocked' }, { status: 403 }));
    expect((await f.App.api('/users')).status).toBe(403);
    expect(f.location.replace).not.toHaveBeenCalled();
    await expect(f.App.api('/profile')).rejects.toMatchObject({ status: 401 });
    expect(f.location.replace).toHaveBeenCalledOnce();
    const g = fixture();
    g.window.UiGuard.passCheck.mockResolvedValueOnce(true);
    g.fetch.mockResolvedValueOnce(Response.json({ code: 'human_check_required' }, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(g.App.api('/profile')).rejects.toMatchObject({ status: 401 });
    expect(g.fetch).toHaveBeenCalledTimes(2);
    for (const [, init] of g.fetch.mock.calls) expect(init.headers).toMatchObject({ 'X-Test': 'guard', 'X-API-Key': 'current' });
  });

  it('старый запрос не стирает новый ключ другой вкладки даже до события storage', async () => {
    const f = fixture();
    f.SessionView.watch(f.App);
    f.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const pending = f.App.api('/profile');
    f.localStorage.setItem('apiKey', 'next');
    await expect(pending).rejects.toMatchObject({ status: 401 });
    expect(f.localStorage.getItem('apiKey')).toBe('next');
    expect(f.location.reload).toHaveBeenCalledOnce();
    expect(f.location.replace).not.toHaveBeenCalled();
  });

  it('возврат из кеша браузера после выхода не раскрывает старый кабинет', () => {
    const f = fixture();
    f.SessionView.watch(f.App);
    f.SessionView.reveal();
    f.listeners.pagehide({ persisted: true });
    expect(f.classes.has('sf-suspended')).toBe(true);
    f.localStorage.removeItem('apiKey');
    f.listeners.pageshow({ persisted: true });
    expect(f.classes.has('sf-starting')).toBe(true);
    expect(f.location.replace).toHaveBeenCalledWith('/?login=1');
  });
});

describe('переходы в профиль и справочник', () => {
  it('показывает проверенный профиль без второго запроса и отбрасывает запоздалый ответ', async () => {
    const grid = { inert: false };
    const email = { value: '' };
    const elements: Record<string, any> = {
      'view-profile': { querySelector: () => grid, classList: { remove: vi.fn() } },
      'profile-load-state': {}, 'profile-email': email, 'profile-tg-token': {}, 'profile-tg-chat': {},
    };
    const document = { getElementById: (id: string) => elements[id], querySelectorAll: () => [] };
    const apiJson = vi.fn();
    const profile = runInNewContext(js('profile') + '\nwindow.Profile;', {
      document, window: {}, App: { apiJson }, ProductAssistantSettings: { load: vi.fn() },
    });
    Object.assign(profile, { loadOnecStatus: vi.fn(), renderChatChips: vi.fn() });
    await profile.load({ data: { email: 'dev@example.test' } });
    expect(apiJson).not.toHaveBeenCalled();
    expect(email.value).toBe('dev@example.test');
    let finish!: (value: unknown) => void;
    apiJson.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ data: { email: 'current@example.test' } });
    const old = profile.load();
    expect(grid.inert).toBe(true);
    await profile.load();
    expect(grid.inert).toBe(false);
    expect(email.value).toBe('current@example.test');
    email.value = 'edited@example.test';
    finish({ data: { email: 'old@example.test' } });
    await old;
    expect(email.value).toBe('edited@example.test');
  });

  it('позволяет повторить первую загрузку поставщиков и сохраняет список при сбое обновления', async () => {
    const retry: { onclick?: () => Promise<void> } = {};
    const wrap = { innerHTML: '', querySelector: () => retry, getClientRects: () => [{}] };
    const apiJson = vi.fn().mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ suppliers: [{ inn: '123', name: 'Поставщик' }] })
      .mockRejectedValueOnce(new Error('offline'));
    const suppliers = runInNewContext(js('suppliers') + '\nSuppliers;', {
      document: { getElementById: () => wrap }, window: {}, URLSearchParams,
      App: { apiJson, notify: vi.fn(), esc: String }, ViewPosition: { capture: () => vi.fn() },
    });
    await suppliers.refresh();
    expect(wrap.innerHTML).toContain('Повторить');
    await retry.onclick!();
    const html = wrap.innerHTML;
    expect(html).toContain('Поставщик');
    await suppliers.refresh();
    expect(wrap.innerHTML).toBe(html);
  });
});

describe('прокрутка при переходах', () => {
  it('при ошибке новой накладной не раскрывает предыдущую и повторяет запрос нужного документа', async () => {
    const flags = new Set<string>();
    const detail = {
      style: {},
      classList: { add: (s: string) => flags.add(s), remove: (s: string) => flags.delete(s), contains: (s: string) => flags.has(s) },
    };
    const elements: Record<string, any> = {
      'invoices-list': { style: {} }, 'invoice-detail': detail, 'ic-retry': {},
    };
    const document = { body: { classList: { remove: vi.fn() } }, getElementById: (id: string) => elements[id] };
    const InvoiceCard = { inv: { id: 2 }, closeMenu: vi.fn() };
    const apiJson = vi.fn().mockRejectedValue(new Error('offline'));
    const Invoices = runInNewContext(js('invoices') + '\nInvoices;', {
      document, InvoiceCard, App: { apiJson }, location: { hash: '#/invoices/3' },
      OnecCatalog: { load: vi.fn() }, InvoicePhotoViewer: { close: vi.fn() },
    });
    Object.assign(Invoices, { _currentInvoiceId: 2, switchTab: vi.fn(), _markVisited: vi.fn() });
    const pending = Invoices.showDetail(3);
    expect(flags.has('is-loading')).toBe(true);
    await pending;
    expect(flags.has('has-load-error')).toBe(true);
    expect(InvoiceCard.inv).toBeNull();
    await elements['ic-retry'].onclick();
    expect(apiJson.mock.calls).toEqual([['/invoices/3'], ['/invoices/3']]);
  });

  it('различает посещения одного раздела, восстанавливает историю и сохраняет глубину в /m/', () => {
    const { App, ViewPosition, history, window, location } = fixture();
    ViewPosition.start();
    App.route();
    const first = history.state;
    expect(first.m).toBe(2);
    window.scrollY = 1080;
    history.state = { m: 3 };
    location.hash = '#/suppliers';
    App.route();
    expect(window.scrollY).toBe(0);
    window.scrollY = 630;
    const other = history.state;
    history.state = { m: 4 };
    location.hash = '#/invoices';
    App.route();
    expect(window.scrollY).toBe(0);
    history.state = other;
    location.hash = '#/suppliers';
    App.route();
    expect(window.scrollY).toBe(630);
    history.state = first;
    location.hash = '#/invoices';
    App.route();
    expect(window.scrollY).toBe(1080);
  });

  it('ссылка «К накладным» сохраняет место и после перехода к соседнему документу', () => {
    const f = fixture();
    f.ViewPosition.start();
    f.App.route();
    f.window.scrollY = 980;
    for (const hash of ['#/invoices/12', '#/invoices/13']) {
      f.history.state = {};
      f.location.hash = hash;
      f.App.route();
      expect(f.window.scrollY).toBe(0);
      f.window.scrollY = 250;
    }
    f.history.state = {};
    f.location.hash = '#/invoices';
    f.App.route();
    expect(f.window.scrollY).toBe(980);
  });

  it.each(['back', 'link'])('после F5 в накладной восстанавливает и позицию списка (%s)', action => {
    const f = fixture();
    f.ViewPosition.start();
    f.App.route();
    const list = f.history.state;
    f.window.scrollY = 920;
    f.history.state = {};
    f.location.hash = '#/invoices/14';
    f.App.route();
    f.window.scrollY = 180;
    f.listeners.pagehide({});
    f.App._listY = f.App._routeHash = undefined;
    f.ViewPosition.reset();
    f.window.scrollY = 0;
    f.ViewPosition.start();
    f.App.route();
    expect(f.window.scrollY).toBe(180);
    f.history.state = action === 'back' ? list : {};
    f.location.hash = '#/invoices';
    f.App.route();
    expect(f.window.scrollY).toBe(920);
  });

  it.each(['ready', 'scrolled', 'left'])('возврат после загрузки учитывает действия пользователя (%s)', async action => {
    const f = fixture();
    f.ViewPosition.start();
    f.ViewPosition.enter(() => {});
    f.window.scrollY = 1250;
    f.listeners.pagehide({});
    f.ViewPosition.reset();
    f.window.scrollY = 0;
    f.ViewPosition.start();
    f.root.scrollHeight = 950;
    const done = f.ViewPosition.enter(() => Promise.resolve());
    if (action === 'scrolled') f.window.scrollY = 95;
    if (action === 'left') {
      f.history.state = {};
      f.ViewPosition.enter(() => {});
    }
    f.root.scrollHeight = 3500;
    await done;
    expect(f.window.scrollY).toBe(action === 'ready' ? 1250 : action === 'scrolled' ? 95 : 0);
  });
});
