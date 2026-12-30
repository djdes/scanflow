import { Router, Request, Response } from 'express';
import { userRepo } from '../../database/repositories/userRepo';
import { DEFAULT_PURPOSE_TEMPLATE, effectivePurposeTemplate } from '../../sber/purposeTemplate';
import { sendNotification, smtpConfigured } from '../../utils/mailer';
import { sendMessage, getMe, getUpdates } from '../../notifications/telegram/telegramClient';
import {
  parseChatIds, parseValidChatIds, serializeChatIds, isValidChatId, MAX_CHAT_IDS,
} from '../../notifications/telegram/chatIds';
import { ALL_NOTIFY_MODES, ALL_EVENT_TYPES, type NotifyMode, type EventType } from '../../notifications/types';
import { logger } from '../../utils/logger';
import { hashPassword } from '../../auth/password';
import { getEngineFlags } from '../../services/engineFlags';
import { getCompanyAllKgSetting, setCompanyAllKg } from '../../services/companyUnits';
import { isReservedEmail } from '../../auth/reservedIdentity';
import { DEFAULT_LOCALE, isLocale } from '../../i18n/locales';
import { CURRENCY_COOKIE, isCurrency } from '../../i18n/currency';
import { PENDING_LOCALE_COOKIE, SITE_LOCALE_COOKIE } from '../../i18n/siteLocale';

const router = Router();

function setSiteLocaleCookie(req: Request, res: Response, locale: string): void {
  const secure = req.secure || req.get('x-forwarded-proto') === 'https';
  res.cookie(SITE_LOCALE_COOKIE, locale, {
    maxAge: 365 * 24 * 60 * 60 * 1000,
    sameSite: 'lax',
    path: '/',
    secure,
    httpOnly: false,
  });
  res.clearCookie(PENDING_LOCALE_COOKIE, { path: '/' });
}

const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Валидация chat_id живёт в notifications/telegram/chatIds.ts — там же, где
// разбор списка, чтобы правило было одно на весь проект.
// Telegram bot token shape: <bot_id>:<35-char-secret>. Examples differ in
// length, so we just check the basic shape <digits>:<at-least-30-chars>.
const BOT_TOKEN_RX = /^\d+:[A-Za-z0-9_-]{30,}$/;

router.get('/', async (req: Request, res: Response) => {
  if (!req.user) { res.status(401).json({ error: 'Нужно войти заново' }); return; }

  const cfg = await userRepo.getNotifyConfig(req.user.id);
  if (!cfg) { res.status(404).json({ error: 'Настройки пользователя не найдены' }); return; }

  const tg = await userRepo.getTelegramConfig(req.user.id);

  res.json({
    data: {
      id: req.user.id,
      username: req.user.username,
      role: req.user.role,
      is_superadmin: Boolean(req.user.is_superadmin),
      // Legacy email fields — kept in API for back-compat. UI ignores them.
      email: cfg.email,
      notify_mode: cfg.notify_mode,
      smtp_configured: smtpConfigured(),
      // Active fields
      notify_events: cfg.notify_events,
      telegram_chat_id: tg?.chat_id ?? null,
      telegram_bot_token_set: !!tg?.bot_token,
      // «Всё в кг» — настройка компании; units_all_kg_platform — общий выключатель админа.
      units_all_kg: await getCompanyAllKgSetting(req.user.id),
      units_all_kg_platform: (await getEngineFlags()).all_kg,
      locale: req.user.locale && isLocale(req.user.locale) ? req.user.locale : DEFAULT_LOCALE,
      currency_pref: req.user.currency_pref && isCurrency(req.user.currency_pref) ? req.user.currency_pref : null,
      can_edit_translations: Boolean(req.user.can_edit_translations),
      can_manage_languages: req.user.role === 'admin' || Boolean(req.user.is_superadmin),
    },
  });
});

router.patch('/locale', async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!req.user) { res.status(401).json({ error: 'Нужно войти заново' }); return; }
  const locale = (req.body ?? {}).locale;
  if (!isLocale(locale)) {
    res.status(400).json({ error: 'Неизвестный язык' });
    return;
  }
  await userRepo.setLocale(req.user.id, locale);
  setSiteLocaleCookie(req, res, locale);
  res.json({ data: { locale } });
});

router.patch('/currency', async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!req.user) { res.status(401).json({ error: 'Нужно войти заново' }); return; }
  const raw = (req.body ?? {}).currency;
  const next = raw === null || raw === '' || raw === 'AUTO' ? null : raw;
  if (next !== null && !isCurrency(next)) {
    res.status(400).json({ error: 'Неизвестная валюта' });
    return;
  }
  await userRepo.setCurrencyPref(req.user.id, next);
  const secure = req.secure || req.get('x-forwarded-proto') === 'https';
  const locale = req.user.locale && isLocale(req.user.locale) ? req.user.locale : DEFAULT_LOCALE;
  if (next) {
    res.cookie(CURRENCY_COOKIE, `${locale}:${next}`, {
      maxAge: 365 * 24 * 60 * 60 * 1000,
      sameSite: 'lax',
      path: '/',
      secure,
      httpOnly: false,
    });
  } else {
    res.clearCookie(CURRENCY_COOKIE, { path: '/' });
  }
  res.json({ data: { currency_pref: next } });
});

router.patch('/', async (req: Request, res: Response) => {
  if (!req.user) { res.status(401).json({ error: 'Нужно войти заново' }); return; }
  const { email, notify_mode, notify_events, telegram_chat_id, telegram_bot_token, units_all_kg, locale } = req.body ?? {};

  const userUpdate: Record<string, unknown> = {};
  const tgUpdate: { chat_id?: string | null; bot_token?: string | null } = {};

  if (email !== undefined) {
    if (email !== null && (typeof email !== 'string' || !EMAIL_RX.test(email))) {
      res.status(400).json({ error: 'Неверный email' }); return;
    }
    const next = typeof email === 'string' ? email.toLowerCase() : null;
    // Адрес — это вход и восстановление доступа: чужой занять нельзя. Проверяем
    // только при смене, чтобы сохранение профиля со своим адресом не ломалось.
    if (next && next !== (req.user.email ?? '').toLowerCase()) {
      const other = await userRepo.findByEmail(next);
      if ((other && other.id !== req.user.id) || (isReservedEmail(next) && !req.user.is_superadmin)) {
        res.status(409).json({ error: 'Этот email уже используется другим аккаунтом' }); return;
      }
    }
    userUpdate.email = next;
  }
  if (notify_mode !== undefined) {
    if (!ALL_NOTIFY_MODES.includes(notify_mode as NotifyMode)) {
      res.status(400).json({ error: `notify_mode must be one of: ${ALL_NOTIFY_MODES.join(', ')}` }); return;
    }
    userUpdate.notify_mode = notify_mode;
  }
  if (notify_events !== undefined) {
    if (!Array.isArray(notify_events)) { res.status(400).json({ error: 'notify_events must be an array' }); return; }
    for (const e of notify_events) {
      if (!ALL_EVENT_TYPES.includes(e as EventType)) {
        res.status(400).json({ error: `Unknown event type: ${e}` }); return;
      }
    }
    userUpdate.notify_events = notify_events;
  }
  if (telegram_chat_id !== undefined) {
    // Принимаем список: пользователь копирует id откуда угодно, поэтому
    // разделителем может быть запятая, точка с запятой, пробел или перевод
    // строки. Храним в каноническом виде «id,id,id».
    if (telegram_chat_id === null) {
      tgUpdate.chat_id = null;
    } else if (typeof telegram_chat_id !== 'string') {
      res.status(400).json({ error: 'telegram_chat_id must be a string or null' }); return;
    } else {
      const ids = parseChatIds(telegram_chat_id);
      const bad = ids.filter(v => !isValidChatId(v));
      if (bad.length) {
        res.status(400).json({ error: `Не похоже на chat_id: ${bad.slice(0, 3).join(', ')}` }); return;
      }
      if (ids.length > MAX_CHAT_IDS) {
        res.status(400).json({ error: `Слишком много чатов: ${ids.length}, максимум ${MAX_CHAT_IDS}` }); return;
      }
      tgUpdate.chat_id = serializeChatIds(ids);   // пустая строка → null, уведомления выключены
    }
  }
  if (telegram_bot_token !== undefined) {
    if (telegram_bot_token !== null && (typeof telegram_bot_token !== 'string' || !BOT_TOKEN_RX.test(telegram_bot_token))) {
      res.status(400).json({ error: 'Токен бота выглядит иначе: цифры, двоеточие и ключ — скопируйте его из @BotFather целиком' }); return;
    }
    tgUpdate.bot_token = telegram_bot_token;
  }

  if (units_all_kg !== undefined && typeof units_all_kg !== 'boolean') {
    res.status(400).json({ error: 'units_all_kg must be boolean' }); return;
  }
  if (locale !== undefined && !isLocale(locale)) {
    res.status(400).json({ error: 'Неизвестный язык' }); return;
  }
  const hasUserUpdates = Object.keys(userUpdate).length > 0;
  const hasTgUpdates = Object.keys(tgUpdate).length > 0;

  if (!hasUserUpdates && !hasTgUpdates && units_all_kg === undefined && locale === undefined) {
    res.status(400).json({ error: 'Нечего сохранять' }); return;
  }

  if (hasUserUpdates) {
    await userRepo.setNotifyConfig(req.user.id, userUpdate);
  }
  if (hasTgUpdates) {
    await userRepo.setTelegramConfig(req.user.id, tgUpdate);
  }
  if (typeof units_all_kg === 'boolean') {
    await setCompanyAllKg(req.user.id, units_all_kg);
    logger.info('Company units setting changed', { userId: req.user.id, units_all_kg });
  }
  if (isLocale(locale)) {
    await userRepo.setLocale(req.user.id, locale);
    setSiteLocaleCookie(req, res, locale);
  }

  // Return fresh state (same shape as GET)
  const cfg = await userRepo.getNotifyConfig(req.user.id);
  const tg = await userRepo.getTelegramConfig(req.user.id);
  res.json({
    data: {
      email: cfg?.email ?? null,
      notify_mode: cfg?.notify_mode ?? 'digest_hourly',
      notify_events: cfg?.notify_events ?? [],
      smtp_configured: smtpConfigured(),
      telegram_chat_id: tg?.chat_id ?? null,
      telegram_bot_token_set: !!tg?.bot_token,
      units_all_kg: await getCompanyAllKgSetting(req.user.id),
      units_all_kg_platform: (await getEngineFlags()).all_kg,
      locale: isLocale(locale) ? locale : (req.user.locale && isLocale(req.user.locale) ? req.user.locale : DEFAULT_LOCALE),
    },
  });
});

// Смена своего пароля из Профиля — без старого пароля и без письма (решение
// владельца 2026-11-04): кто вошёл, тот и меняет. Пользователь — только из
// ключа (req.user), не из тела. Ключ API не меняется: текущий вход и
// интеграции на этом ключе продолжают работать.
const MIN_PASSWORD_LEN = 6;
const MAX_PASSWORD_LEN = 200;

router.post('/password', async (req: Request, res: Response) => {
  if (!req.user) { res.status(401).json({ error: 'Нужно войти заново' }); return; }
  const password = (req.body ?? {}).password;
  if (typeof password !== 'string' || password.trim().length < MIN_PASSWORD_LEN) {
    res.status(400).json({ error: `Пароль должен быть не короче ${MIN_PASSWORD_LEN} символов` });
    return;
  }
  if (password.length > MAX_PASSWORD_LEN) {
    res.status(400).json({ error: `Пароль должен быть не длиннее ${MAX_PASSWORD_LEN} символов` });
    return;
  }
  await userRepo.updatePasswordHash(req.user.id, hashPassword(password));
  logger.info('Password changed from profile', { userId: req.user.id });
  res.json({ data: { ok: true } });
});

// Legacy: kept for back-compat. Sends a test email if SMTP is set up. UI no
// longer surfaces this — Telegram replaced email — but the endpoint stays
// alive so older bookmarks / scripts don't 404.
router.post('/test-email', async (req: Request, res: Response) => {
  if (!req.user) { res.status(401).json({ error: 'Нужно войти заново' }); return; }
  const cfg = await userRepo.getNotifyConfig(req.user.id);
  if (!cfg?.email) { res.status(400).json({ error: 'Не указан email' }); return; }
  if (!smtpConfigured()) { res.status(503).json({ error: 'Отправка почты на сервере не настроена' }); return; }
  try {
    await sendNotification(
      cfg.email,
      'Тестовое письмо',
      `<p>Это тестовое письмо от ScanFlow на адрес <b>${cfg.email}</b>.</p>`,
    );
    res.json({ data: { ok: true } });
  } catch (err) {
    logger.warn('test-email failed', { error: (err as Error).message });
    res.status(500).json({ error: (err as Error).message });
  }
});

router.post('/test-telegram', async (req: Request, res: Response) => {
  if (!req.user) { res.status(401).json({ error: 'Нужно войти заново' }); return; }
  const tg = await userRepo.getTelegramConfig(req.user.id);
  if (!tg?.chat_id || !tg?.bot_token) {
    res.status(400).json({ error: 'Сначала подключите Telegram-бота в профиле' });
    return;
  }
  const chatIds = parseValidChatIds(tg.chat_id);
  if (chatIds.length === 0) {
    res.status(400).json({ error: 'Сначала подключите Telegram-бота в профиле' });
    return;
  }
  // Шлём в КАЖДЫЙ чат и отвечаем поштучно: при нескольких получателях общий
  // «ошибка» бесполезен — непонятно, какой именно чат настроен неверно.
  const text = '🧪 Тестовое сообщение от ScanFlow.\n\nЕсли вы это видите — настройка Telegram-уведомлений работает.';
  const results: Array<{ chat_id: string; ok: boolean; error?: string }> = [];
  for (const chatId of chatIds) {
    try {
      await sendMessage(tg.bot_token, chatId, text);
      results.push({ chat_id: chatId, ok: true });
    } catch (err) {
      const message = (err as Error).message;
      logger.warn('test-telegram failed', { chatId, error: message });
      results.push({ chat_id: chatId, ok: false, error: message });
    }
  }
  const okCount = results.filter(r => r.ok).length;
  // 200 даже при частичном успехе: доставка в часть чатов — валидный результат,
  // фронт покажет построчно, где прошло, а где нет. 500 только если не ушло никуда.
  res.status(okCount > 0 ? 200 : 500).json({
    data: { ok: okCount === results.length, sent: okCount, total: results.length, results },
    ...(okCount === 0 ? { error: results[0]?.error || 'Не удалось отправить' } : {}),
  });
});

// Confirmation message sent to the chat after we successfully find chat_id.
// Plain text — no parse_mode (matches telegramClient convention).
const CHAT_ID_CONFIRMATION_TEMPLATE =
  '✅ Готово!\n\n' +
  'Ваш Chat ID: {chatId}\n\n' +
  'Скопируйте это число и вставьте в поле «Chat ID» в дашборде ScanFlow, ' +
  'затем нажмите «Сохранить».\n\n' +
  'После этого вы будете получать уведомления о накладных прямо в этот чат.';

// POST /api/profile/lookup-telegram-chat-id
//
// Helper for users who don't want to dig through raw getUpdates JSON. The flow is:
//   1. User types Bot Token (or has it saved in DB).
//   2. User opens their bot in Telegram and writes /start (sends any message).
//   3. User clicks "Найти" in the dashboard.
//   4. We call getMe to validate token + get bot's @username (for the t.me link).
//   5. We call getUpdates and pick the most recent private chat.
//   6. We send the confirmation message containing chat_id to that chat.
//   7. Frontend receives chat_id and pre-fills the Chat ID input.
//
// The user still has to click "Сохранить" — we don't auto-persist. That keeps the
// click-Save habit consistent with the rest of the form.
router.post('/lookup-telegram-chat-id', async (req: Request, res: Response) => {
  if (!req.user) { res.status(401).json({ error: 'Нужно войти заново' }); return; }

  // Token may come from request body (user just typed it but hasn't saved yet)
  // or from DB (already saved). Body takes precedence.
  const tokenFromBody = req.body?.telegram_bot_token;
  if (tokenFromBody !== undefined && tokenFromBody !== null) {
    if (typeof tokenFromBody !== 'string' || !BOT_TOKEN_RX.test(tokenFromBody)) {
      res.status(400).json({ error: 'Токен бота выглядит иначе: цифры, двоеточие и ключ — скопируйте его из @BotFather целиком' });
      return;
    }
  }
  const tg = await userRepo.getTelegramConfig(req.user.id);
  const token = (tokenFromBody as string | undefined) || tg?.bot_token || null;
  if (!token) {
    res.status(400).json({ error: 'Не указан токен Telegram-бота' });
    return;
  }

  // Step 1: getMe validates the token and gives us the bot's @username
  // (we use it for the t.me deep-link in error responses).
  let botUsername: string;
  try {
    const me = await getMe(token);
    botUsername = me.username;
  } catch (err) {
    const msg = (err as Error).message;
    if (msg.includes('401') && msg.includes('Unauthorized')) {
      // Токен бота — поле формы. 401 завершил бы действующий вход в ScanFlow.
      res.status(400).json({ error: 'Telegram не принял токен бота — проверьте его' });
      return;
    }
    logger.warn('lookup: getMe failed', { error: msg });
    res.status(500).json({ error: `Telegram API failed: ${msg}` });
    return;
  }

  // Step 2: getUpdates and find the most recent private chat
  let updates;
  try {
    updates = await getUpdates(token);
  } catch (err) {
    const msg = (err as Error).message;
    logger.warn('lookup: getUpdates failed', { error: msg });
    res.status(500).json({ error: `Telegram API failed: ${msg}` });
    return;
  }

  const privateChats = updates
    .filter(u => u.message?.chat?.type === 'private' && u.message.chat.id != null)
    .map(u => ({ chat_id: String(u.message!.chat.id), update_id: u.update_id }))
    .sort((a, b) => b.update_id - a.update_id);

  if (privateChats.length === 0) {
    res.status(404).json({
      error: 'no_updates',
      bot_username: botUsername,
      message: 'Напишите боту /start и попробуйте снова',
    });
    return;
  }

  const chatId = privateChats[0].chat_id;

  // Step 3: send the confirmation message. If this fails, the user still has the
  // chat_id in our response — don't fail the whole call.
  let confirmationSent = false;
  try {
    await sendMessage(
      token,
      chatId,
      CHAT_ID_CONFIRMATION_TEMPLATE.replace('{chatId}', chatId),
    );
    confirmationSent = true;
  } catch (err) {
    logger.warn('lookup: confirmation send failed', {
      chatId,
      botUsername,
      error: (err as Error).message,
    });
  }

  res.json({
    data: {
      chat_id: chatId,
      bot_username: botUsername,
      confirmation_sent: confirmationSent,
    },
  });
});

// GET /api/profile/sber-template — текущий шаблон назначения платежа
router.get('/sber-template', async (req: Request, res: Response) => {
  if (!req.user) { res.status(401).json({ error: 'Нужно войти заново' }); return; }
  const template = await userRepo.getPurposeTemplate(req.user.id);
  res.json({ template: effectivePurposeTemplate(template), default_template: DEFAULT_PURPOSE_TEMPLATE });
});

// PATCH /api/profile/sber-template — обновить шаблон
router.patch('/sber-template', async (req: Request, res: Response) => {
  if (!req.user) { res.status(401).json({ error: 'Нужно войти заново' }); return; }
  const template = (req.body as { template?: string }).template;
  if (typeof template !== 'string' || template.length === 0 || template.length > 400) {
    res.status(400).json({ error: 'template must be a non-empty string up to 400 chars' });
    return;
  }
  await userRepo.setPurposeTemplate(req.user.id, template);
  res.json({ success: true, template });
});

export default router;
