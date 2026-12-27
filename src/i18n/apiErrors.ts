import type { NextFunction, Request, Response } from 'express';
import { DEFAULT_LOCALE, isLocale, type Locale } from './locales';
import { serverT } from './serverT';
import { parseCookie, SITE_LOCALE_COOKIE } from './siteLocale';

/**
 * Локализация ошибок API (`res.status(4xx/5xx).json({ error })`):
 * для `ru` ответы не изменяются вообще (100% обратная совместимость).
 * Для нерусских локалей известные русские сообщения переводятся через
 * каталог `apiError.*` (с кодом `error_code` для клиентской обработки).
 */

const EXACT_ERROR_MAP: Readonly<Record<string, string>> = {
  'Нужно войти заново': 'apiError.unauthorized',
  'Invalid or missing API key': 'apiError.invalidApiKey',
  'Доступ к аккаунту приостановлен администратором': 'apiError.accountBlocked',
  'Доступно только администратору': 'apiError.adminOnly',
  'Неизвестный язык': 'apiError.unknownLocale',
  'Неизвестная валюта': 'apiError.unknownCurrency',
  'Неверный email': 'apiError.invalidEmail',
  'Этот email уже используется другим аккаунтом': 'apiError.emailInUse',
  'Настройки пользователя не найдены': 'apiError.profileNotFound',
  'Нечего сохранять': 'apiError.nothingToSave',
  'Неверный логин или пароль': 'apiError.badCredentials',
  'Слишком много попыток входа. Попробуйте через несколько минут': 'apiError.rateLimitedLogin',
  'Слишком много попыток входа, попробуйте позже': 'apiError.rateLimitedLogin',
  'Слишком много загрузок подряд. Подождите немного': 'apiError.rateLimitedUpload',
  'Токен бота выглядит иначе: цифры, двоеточие и ключ — скопируйте его из @BotFather целиком': 'apiError.invalidBotToken',
  'Накладная не найдена': 'apiError.invoiceNotFound',
  'Пользователь не найден': 'apiError.userNotFound',
  'Файл не передан': 'apiError.fileMissing',
  'Файл слишком большой': 'errors.tooLarge',
  'Нет доступа': 'errors.forbidden',
  'Not found': 'errors.notFound',
  'Внутренняя ошибка сервера': 'apiError.internal',
};

function parseAcceptLanguage(header: string | undefined): Locale | null {
  if (!header) return null;
  const parts = header.split(',');
  for (const part of parts) {
    const tag = part.split(';')[0]?.trim().toLowerCase() ?? '';
    const primary = tag.split('-')[0];
    if (isLocale(primary)) return primary;
  }
  return null;
}

export function resolveRequestLocale(req: Request): Locale {
  if (req.user?.locale && isLocale(req.user.locale)) return req.user.locale;
  const cookieLocale = parseCookie(req.headers.cookie, SITE_LOCALE_COOKIE);
  if (isLocale(cookieLocale)) return cookieLocale;
  const headerLocale = parseAcceptLanguage(req.headers['accept-language']);
  return headerLocale ?? DEFAULT_LOCALE;
}

export function localizeApiErrorText(
  message: string,
  locale: Locale,
  opts?: { cacheDir?: string },
): { text: string; code: string | null } {
  if (locale === DEFAULT_LOCALE || !message) return { text: message, code: null };
  const trimmed = message.trim();
  const key = EXACT_ERROR_MAP[trimmed];
  if (key) {
    return {
      text: serverT(locale, key, undefined, message, opts),
      code: key.replace(/^(?:apiError|errors)\./, ''),
    };
  }
  if (/^Не похоже на chat_id:/i.test(trimmed)) {
    const tail = trimmed.slice(trimmed.indexOf(':') + 1).trim();
    return {
      text: serverT(locale, 'apiError.invalidChatId', { detail: tail }, message, opts),
      code: 'invalidChatId',
    };
  }
  if (/^Слишком много чатов:/i.test(trimmed)) {
    return {
      text: serverT(locale, 'apiError.tooManyChats', undefined, message, opts),
      code: 'tooManyChats',
    };
  }
  return { text: message, code: null };
}

/**
 * Middleware для `/api/*`: переводит поле `error` в JSON-ответах с кодом `>= 400`
 * на язык пользователя. Для `ru` — no-op.
 */
export function localizeApiErrorsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const origJson = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (
      res.statusCode >= 400
      && body
      && typeof body === 'object'
      && !Array.isArray(body)
      && typeof (body as { error?: unknown }).error === 'string'
    ) {
      const locale = resolveRequestLocale(req);
      if (locale !== DEFAULT_LOCALE) {
        const record = body as Record<string, unknown>;
        const localized = localizeApiErrorText(record.error as string, locale);
        if (localized.code) {
          return origJson({
            ...record,
            error: localized.text,
            ...(record.error_code ? {} : { error_code: localized.code }),
          });
        }
      }
    }
    return origJson(body);
  }) as Response['json'];
  next();
}
