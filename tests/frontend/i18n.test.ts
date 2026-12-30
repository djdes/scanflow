import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

function cabinet() {
  const localStorage = { getItem: (key: string) => key === 'apiKey' ? 'test' : '', setItem: vi.fn(), removeItem: vi.fn() };
  const location = { protocol: 'https:', search: '', reload: vi.fn() };
  const document = {
    cookie: 'scanflow.site-locale=de', documentElement: { classList: { add: vi.fn() } },
    getElementById: () => null, addEventListener: vi.fn(),
  };
  const fetch = vi.fn(async (url: string) => ({
    ok: true,
    json: async () => ({ locale: new URL(url, 'https://example.test').searchParams.get('locale') }),
  }));
  const window = { addEventListener: vi.fn() };
  const scripts = ['i18n', 'session-view', 'app'].map(name => readFileSync('public/js/' + name + '.js', 'utf8'));
  const { App, SfI18n } = runInNewContext(scripts.join('\n') + '\nwindow;', {
    document, location, window, localStorage, sessionStorage: localStorage, fetch, URLSearchParams,
  });
  App.apiJson = vi.fn().mockResolvedValue({});
  App.notify = vi.fn();
  return { App, SfI18n, fetch, document, localStorage, location };
}

describe('язык аккаунта в полном кабинете', () => {
  it('сначала выбирает язык профиля, даже если cookie другого языка', async () => {
    const { SfI18n, fetch } = cabinet();
    await SfI18n.init('cabinet', Promise.resolve({ data: { locale: 'en', currency_pref: 'PLN' } }));
    expect(fetch.mock.calls.filter(([url]) => url.includes('/bundle?')).map(([url]) => url))
      .toEqual(['/api/i18n/bundle?locale=en&scope=cabinet&textMap=1']);
    expect(SfI18n.locale).toBe('en');
    expect(SfI18n.currency).toBe('PLN');
  });

  it('сохраняет выбор через API до перезагрузки и не оставляет его следующему аккаунту', async () => {
    const { App, SfI18n, location, document } = cabinet();
    await SfI18n.setUserLocale('pl');
    expect(App.apiJson).toHaveBeenCalledWith('/profile/locale', { method: 'PATCH', body: { locale: 'pl' } });
    expect(document.cookie).toContain('scanflow.pending-locale=; Path=/; Max-Age=-1');
    expect(location.reload).toHaveBeenCalledOnce();
  });

  it('не меняет cookie, другие вкладки и страницу при ошибке записи', async () => {
    const { App, SfI18n, localStorage, document, location } = cabinet();
    App.apiJson.mockRejectedValueOnce(new Error('offline'));
    await expect(SfI18n.setUserLocale('pl')).rejects.toThrow('offline');
    expect(document.cookie).toBe('scanflow.site-locale=de');
    expect(localStorage.setItem).not.toHaveBeenCalled();
    expect(location.reload).not.toHaveBeenCalled();
  });

  it('до входа хранит явный выбор для авторизации', async () => {
    const { App, SfI18n, document } = cabinet();
    App.apiKey = '';
    await SfI18n.setUserLocale('uz');
    expect(App.apiJson).not.toHaveBeenCalled();
    expect(document.cookie).toContain('scanflow.pending-locale=uz');
  });
});
