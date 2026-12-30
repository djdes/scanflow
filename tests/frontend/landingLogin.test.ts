import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const landing = readFileSync('public/js/landing.js', 'utf8');

function loginPage(url: string, previousState: unknown = null) {
  const values = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
  const handlers: Record<string, (event: any) => any> = {};
  const listen = (name: string, handle: (event: any) => any) => { handlers[name] = handle; };
  const flags = new Set<string>();
  const classList = {
    add: (s: string) => flags.add(s), remove: (s: string) => flags.delete(s), contains: (s: string) => flags.has(s),
  };
  const location = Object.assign(new URL(url, 'https://example.test'), { replace: vi.fn(), assign: vi.fn() });
  const history = {
    state: previousState,
    replaceState(state: unknown, _: string, target?: string) {
      this.state = state;
      if (target) location.href = new URL(target, location).href;
    },
  };
  const modal = {
    classList, dataset: { mode: '' }, querySelectorAll: () => [], querySelector: () => ({}),
    setAttribute(name: string, value: string) { if (name === 'data-mode') this.dataset.mode = value; },
  };
  const elements: Record<string, any> = {
    'login-modal': modal, 'login-form': { addEventListener: listen },
    'login-username': { value: 'user' }, 'login-password': { value: 'example' }, 'login-submit': { textContent: 'Войти' },
  };
  const document = {
    getElementById: (id: string) => elements[id], querySelector: () => null, querySelectorAll: () => [],
    addEventListener: listen, body: { classList }, documentElement: { classList, setAttribute: vi.fn() },
  };
  const window = { location, matchMedia: () => ({ matches: false }), addEventListener: vi.fn() };
  const fetch = vi.fn();
  runInNewContext(landing, {
    document, location, window, history, localStorage, sessionStorage: { removeItem: vi.fn(), getItem: () => null },
    fetch, URLSearchParams, AbortController, setTimeout: vi.fn(),
  });
  const submit = () => handlers.submit({ preventDefault: vi.fn() });
  const close = () => handlers.keydown({ key: 'Escape' });
  return { modal, history, location, fetch, localStorage, submit, close };
}

describe('форма входа на главной', () => {
  it('сохраняет внутреннюю ссылку после F5, не оставляя номер документа в строке запроса', async () => {
    const first = loginPage('/?login=1&utm_source=test#/invoices/42?item=7');
    expect(first.modal.classList.contains('open')).toBe(true);
    expect(first.location.href).toBe('https://example.test/?utm_source=test');
    const page = loginPage(first.location.href, first.history.state);
    page.fetch.mockResolvedValue(Response.json({ apiKey: 'example' }));
    await Promise.all([page.submit(), page.submit()]);
    expect(page.fetch).toHaveBeenCalledOnce();
    expect(page.location.replace.mock.calls).toEqual([['/app.html#/invoices/42?item=7']]);
  });

  it('после закрытия формы игнорирует даже успешный ответ уже отправленного запроса', async () => {
    const page = loginPage('/#/invoices/42');
    page.fetch.mockResolvedValue(Response.json({ apiKey: 'example' }));
    const done = page.submit();
    page.close();
    await done;
    expect(page.fetch.mock.calls[0][1].signal.aborted).toBe(true);
    expect(page.location.assign).not.toHaveBeenCalled();
    expect(page.location.replace).not.toHaveBeenCalled();
    expect(page.localStorage.getItem('apiKey')).toBeNull();
    expect(page.history.state).toBeNull();
  });

  it('не перехватывает якоря главной страницы', () => {
    const page = loginPage('/#pricing');
    expect(page.modal.classList.contains('open')).toBe(false);
    expect(page.location.hash).toBe('#pricing');
  });
});
