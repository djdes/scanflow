import { Router, Request, Response } from 'express';
import { createHash, randomBytes } from 'node:crypto';
import QRCode from 'qrcode';
import { userRepo, type User } from '../../database/repositories/userRepo';
import { apiKeyAuth } from '../middleware/auth';
import {
  verifyPassword,
  hashPassword,
  generateApiKey,
  generatePassword,
  generateMagicToken,
} from '../../auth/password';
import { sendAuthEmail } from '../../utils/mailer';
import { logger } from '../../utils/logger';
import { config } from '../../config';
import { consentRepo } from '../../database/repositories/consentRepo';
import { PD_CONSENT_VERSION } from '../../legal/documents';
import { isReservedEmail, isReservedUsername } from '../../auth/reservedIdentity';
import { DEFAULT_LOCALE, isLocale, type Locale } from '../../i18n/locales';
import { parseCookie, PENDING_LOCALE_COOKIE, SITE_LOCALE_COOKIE } from '../../i18n/siteLocale';

const router = Router();

function readPendingLocale(req: Request): Locale | null {
  const fromBody = (req.body as { locale?: unknown } | undefined)?.locale;
  if (isLocale(fromBody)) return fromBody;
  const fromCookie = parseCookie(req.headers.cookie, PENDING_LOCALE_COOKIE);
  return isLocale(fromCookie) ? fromCookie : null;
}

function writeLocaleCookie(req: Request, res: Response, locale: Locale): void {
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

const USERNAME_RE = /^[a-zA-Z0-9_]{3,30}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MIN_PASSWORD_LEN = 6;
const MAGIC_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const PHONE_LOGIN_TTL_SECONDS = 120;
const PHONE_LOGIN_TOKEN_RE = /^[a-f0-9]{64}$/;

function magicTokenExpiry(): Date {
  return new Date(Date.now() + MAGIC_TOKEN_TTL_MS);
}

// Согласие на обработку персональных данных (152-ФЗ): форма регистрации шлёт
// pd_consent: true — отдельная галочка со ссылкой на /consent. Без неё аккаунт
// не создаём.
const PD_CONSENT_REQUIRED = 'Отметьте согласие на обработку персональных данных — без него мы не можем создать аккаунт.';

function hasPdConsent(body: unknown): boolean {
  return (body as { pd_consent?: unknown } | null)?.pd_consent === true;
}

// Журнал согласий (pd_consents): когда, на какую редакцию, с какого адреса.
// Не бросает — аккаунт уже создан, и сбой журнала не должен оставить человека
// без письма; ошибку видно в логе.
async function recordPdConsent(req: Request, userId: number, email: string): Promise<void> {
  try {
    await consentRepo.record({
      userId,
      email,
      document: 'pd_consent',
      version: PD_CONSENT_VERSION,
      ip: req.ip || null,
      userAgent: req.get('user-agent') || null,
    });
  } catch (e) {
    logger.error('pd_consent: failed to record consent', { userId, error: (e as Error).message });
  }
}

// Public origin для ссылок в письмах и QR-входа. В проде — только из настроек
// (PUBLIC_ORIGIN, затем PUBLIC_BASE_URL, по умолчанию https://scanflow.ru):
// заголовок Host присылает клиент, по нему ссылку для входа строить нельзя.
// Локально — адрес запроса.
function publicOrigin(req: Request): string {
  if (process.env.PUBLIC_ORIGIN) return process.env.PUBLIC_ORIGIN;
  if (process.env.NODE_ENV === 'production') return config.publicBaseUrl.replace(/\/$/, '');
  return `${req.protocol}://${req.get('host') || 'localhost'}`;
}

function loginSession(user: User, localeOverride?: Locale) {
  const locale = localeOverride ?? (user.locale && isLocale(user.locale) ? user.locale : DEFAULT_LOCALE);
  return {
    apiKey: user.api_key,
    username: user.username,
    email: user.email,
    role: user.role === 'admin' || user.is_superadmin ? 'admin' : user.role,
    isSuperadmin: Boolean(user.is_superadmin),
    locale,
  };
}

function phoneTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

router.post('/phone-qr', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
}, apiKeyAuth, async (req, res) => {
  const apiKey = req.get('X-API-Key');
  if (!apiKey || !req.user) {
    res.status(401).json({ error: 'Войдите в кабинет ещё раз.' });
    return;
  }

  const token = randomBytes(32).toString('hex');
  // The fragment stays in the browser until the mobile app exchanges it by POST.
  const url = new URL(`/m/#/qr-login/${token}`, publicOrigin(req));
  const image = await QRCode.toDataURL(url.href, { width: 256, margin: 4 });
  const issued = await userRepo.setPhoneLoginToken(req.user.id, apiKey, phoneTokenHash(token), PHONE_LOGIN_TTL_SECONDS);
  if (!issued) {
    res.status(401).json({ error: 'Войдите в кабинет ещё раз.' });
    return;
  }
  res.json({ image, expiresIn: PHONE_LOGIN_TTL_SECONDS });
});

router.post('/phone-qr/consume', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const token = req.body?.token;
  const user = typeof token === 'string' && PHONE_LOGIN_TOKEN_RE.test(token)
    ? await userRepo.consumePhoneLoginToken(phoneTokenHash(token))
    : undefined;
  if (!user) {
    res.status(404).json({ error: 'Код больше не действует. Покажите новый QR-код в профиле.' });
    return;
  }
  res.json(loginSession(user));
});

// Email local-part → кандидат на username, обрезанный до правил USERNAME_RE.
// Если коллизия (логин занят) — пробуем base, base2, base3, …
async function reserveUsernameFromEmail(email: string): Promise<string> {
  const local = email.split('@')[0] || 'user';
  let base = local.toLowerCase().replace(/[^a-z0-9_]/g, '');
  if (base.length < 3) base = `user${base}`;
  if (base.length > 28) base = base.slice(0, 28);

  if (!isReservedUsername(base) && !(await userRepo.findByUsername(base))) return base;
  for (let i = 2; i < 100; i++) {
    const candidate = `${base}${i}`.slice(0, 30);
    if (!(await userRepo.findByUsername(candidate))) return candidate;
  }
  // Космический случай — добавляем random suffix.
  return `${base.slice(0, 22)}_${Math.random().toString(36).slice(2, 8)}`;
}

// POST /api/auth/login — exchange username/email + password for the caller's
// per-user API key. The API key remains the real auth mechanism for /api/* routes;
// login is a UX wrapper so users don't have to paste a raw key.
router.post('/login', async (req: Request, res: Response) => {
  const { username, password } = (req.body ?? {}) as { username?: string; password?: string };

  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    res.status(400).json({ error: 'username and password are required' });
    return;
  }

  const user = await userRepo.findByLogin(username);
  if (!user) {
    res.status(401).json({ error: 'Неверный логин или пароль' });
    return;
  }

  if (!verifyPassword(password, user.password_hash)) {
    res.status(401).json({ error: 'Неверный логин или пароль' });
    return;
  }

  if (user.is_blocked) {
    res.status(403).json({ error: 'Доступ к аккаунту приостановлен администратором' });
    return;
  }

  const pendingLocale = readPendingLocale(req);
  let effectiveLocale: Locale = user.locale && isLocale(user.locale) ? user.locale : DEFAULT_LOCALE;
  if (pendingLocale) {
    effectiveLocale = pendingLocale;
    try {
      await userRepo.setLocale(user.id, pendingLocale);
    } catch (e) {
      logger.warn('Failed to persist pending locale on login', { userId: user.id, error: (e as Error).message });
    }
  }
  writeLocaleCookie(req, res, effectiveLocale);

  try {
    await userRepo.touchLastLogin(user.id);
  } catch (e) {
    logger.warn('Failed to update last_login_at', { userId: user.id, error: (e as Error).message });
  }

  res.json(loginSession(user, effectiveLocale));
});

// POST /api/auth/register — self-service signup. Creates a `user`-role
// account with a freshly-generated API key и сразу возвращает его клиенту,
// чтобы фронт мог авто-залогинить и провести через #/onboarding wizard.
//
// Rate-limited (общий /api/auth лимитер: 20 запросов / 5 минут per-IP).
router.post('/register', async (req: Request, res: Response) => {
  // Регистрация с выдачей ключа прямо в ответе, без подтверждения почты: интерфейс
  // ею не пользуется (он идёт через /register-email). Выключена по умолчанию.
  if (process.env.OPEN_REGISTRATION !== 'true') {
    res.status(410).json({ error: 'Зарегистрируйтесь по email на главной странице', code: 'registration_disabled' });
    return;
  }
  const { username, password, email } = (req.body ?? {}) as {
    username?: string;
    password?: string;
    email?: string;
  };

  if (typeof username !== 'string' || !USERNAME_RE.test(username.trim())) {
    res.status(400).json({ error: 'Логин: 3–30 символов, латиница, цифры, _' });
    return;
  }
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LEN) {
    res.status(400).json({ error: `Пароль должен быть не короче ${MIN_PASSWORD_LEN} символов` });
    return;
  }
  const trimmedEmail = typeof email === 'string' ? email.trim() : '';
  if (trimmedEmail && !EMAIL_RE.test(trimmedEmail)) {
    res.status(400).json({ error: 'Email указан в некорректном формате' });
    return;
  }

  if (!hasPdConsent(req.body)) {
    res.status(400).json({ error: PD_CONSENT_REQUIRED, code: 'pd_consent_required' });
    return;
  }

  const cleanUsername = username.trim();
  const existing = await userRepo.findByUsername(cleanUsername);
  if (existing || isReservedUsername(cleanUsername)) {
    res.status(409).json({ error: 'Логин уже занят' });
    return;
  }
  if (trimmedEmail && (isReservedEmail(trimmedEmail) || (await userRepo.findByEmail(trimmedEmail)))) {
    res.status(409).json({ error: 'Этот email нельзя использовать' });
    return;
  }

  const password_hash = hashPassword(password);
  const api_key = generateApiKey();

  let id: number;
  try {
    id = await userRepo.create({
      username: cleanUsername,
      password_hash,
      api_key,
      role: 'user',
      email: trimmedEmail || null,
    });
  } catch (e) {
    logger.error('Failed to create user during /register', { error: (e as Error).message });
    res.status(500).json({ error: 'Не удалось создать аккаунт. Попробуйте ещё раз.' });
    return;
  }

  const pendingRegLocale = readPendingLocale(req);
  if (pendingRegLocale) {
    await userRepo.setLocale(id, pendingRegLocale).catch(() => {});
    writeLocaleCookie(req, res, pendingRegLocale);
  }
  await recordPdConsent(req, id, trimmedEmail);
  logger.info('User registered via /api/auth/register', { id, username: cleanUsername });
  res.status(201).json({ apiKey: api_key, username: cleanUsername, role: 'user', locale: pendingRegLocale ?? DEFAULT_LOCALE });
});

// POST /api/auth/register-email — email-only регистрация. Сервер генерирует
// username (из local-part), временный пароль и magic-token, и отправляет
// письмо с креденшалами + кнопкой «Открыть кабинет». Ответ клиенту НЕ
// содержит api_key — пользователь должен пройти через email, чтобы убедиться
// что адрес рабочий.
router.post('/register-email', async (req: Request, res: Response) => {
  const { email } = (req.body ?? {}) as { email?: string };
  const trimmedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!trimmedEmail || !EMAIL_RE.test(trimmedEmail)) {
    res.status(400).json({ error: 'Укажите корректный email' });
    return;
  }
  if (!hasPdConsent(req.body)) {
    res.status(400).json({ error: PD_CONSENT_REQUIRED, code: 'pd_consent_required' });
    return;
  }

  const existingByEmail = await userRepo.findByEmail(trimmedEmail);
  if (existingByEmail) {
    await recordPdConsent(req, existingByEmail.id, trimmedEmail);
    // Не раскрываем существование email — отправляем второе письмо с
    // НОВЫМИ магик-токеном и паролем (так же как /recover). Так зумер
    // не упирается в «email уже занят» и не догадывается есть ли
    // акаунт в системе у другого пользователя.
    return sendCredentialsAndRespond(req, res, existingByEmail.id, 'recover', trimmedEmail);
  }
  if (isReservedEmail(trimmedEmail)) {
    res.status(409).json({ error: 'Этот email нельзя использовать' });
    return;
  }

  const username = await reserveUsernameFromEmail(trimmedEmail);
  const tempPassword = generatePassword(12);
  const password_hash = hashPassword(tempPassword);
  const api_key = generateApiKey();
  const magic_token = generateMagicToken();

  let id: number;
  try {
    id = await userRepo.create({
      username,
      password_hash,
      api_key,
      role: 'user',
      email: trimmedEmail,
    });
    await userRepo.setMagicToken(id, magic_token, magicTokenExpiry());
  } catch (e) {
    logger.error('register-email: failed to create user', { error: (e as Error).message });
    res.status(500).json({ error: 'Не удалось создать аккаунт. Попробуйте ещё раз.' });
    return;
  }
  const pendingEmailLocale = readPendingLocale(req);
  if (pendingEmailLocale) {
    await userRepo.setLocale(id, pendingEmailLocale).catch(() => {});
    writeLocaleCookie(req, res, pendingEmailLocale);
  }
  await recordPdConsent(req, id, trimmedEmail);

  try {
    await sendAuthEmail({
      to: trimmedEmail,
      kind: 'welcome',
      username,
      password: tempPassword,
      magicUrl: `${publicOrigin(req)}/magic/${magic_token}`,
      locale: pendingEmailLocale ?? DEFAULT_LOCALE,
    });
  } catch (e) {
    // Письмо не ушло, но аккаунт уже создан. Отдадим 502 чтобы фронт показал
    // «не смогли отправить, попробуй ещё раз» — пользователь не зависнет в
    // успехе без ключевой части потока.
    logger.error('register-email: sendAuthEmail failed', { error: (e as Error).message, email: trimmedEmail });
    res.status(502).json({ error: 'Не удалось отправить письмо. Попробуйте ещё раз через пару минут.' });
    return;
  }

  logger.info('Email-only registration complete', { id, username, email: trimmedEmail });
  res.status(201).json({ ok: true, email: trimmedEmail });
});

// POST /api/auth/recover — восстановление по email. Всегда отвечаем 200 с
// нейтральным сообщением — чтобы атакующий не мог проверять существование
// email перебором (email enumeration). Внутри: если email есть в БД —
// отправим письмо с новым паролем и ссылкой. Пароль меняется только после
// перехода по ссылке (consumeMagicToken): запрос чужого восстановления ничего
// в аккаунте не меняет.
router.post('/recover', async (req: Request, res: Response) => {
  const { email } = (req.body ?? {}) as { email?: string };
  const trimmedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!trimmedEmail || !EMAIL_RE.test(trimmedEmail)) {
    res.status(400).json({ error: 'Укажите корректный email' });
    return;
  }

  const user = await userRepo.findByEmail(trimmedEmail);
  if (!user) {
    // Анти-enumeration: тот же ответ что и при успехе, той же таймингом.
    logger.info('recover: email not found, returning neutral 200', { email: trimmedEmail });
    res.status(200).json({ ok: true });
    return;
  }

  return sendCredentialsAndRespond(req, res, user.id, 'recover', trimmedEmail, user.username);
});

// Общий путь: новый пароль (отложенный) и токен, письмо, ответ 200.
// Используется и /register-email (при коллизии email), и /recover.
async function sendCredentialsAndRespond(
  req: Request,
  res: Response,
  userId: number,
  kind: 'welcome' | 'recover',
  email: string,
  presetUsername?: string
): Promise<void> {
  const newPassword = generatePassword(12);
  const password_hash = hashPassword(newPassword);
  const magic_token = generateMagicToken();

  try {
    await userRepo.setMagicToken(userId, magic_token, magicTokenExpiry(), password_hash);
  } catch (e) {
    logger.error('recover: failed to update creds', { userId, error: (e as Error).message });
    res.status(500).json({ error: 'Внутренняя ошибка. Попробуйте позже.' });
    return;
  }

  // Username нужен для письма — если не передан, идём в БД.
  let username = presetUsername;
  let mailLocale: Locale = readPendingLocale(req) ?? DEFAULT_LOCALE;
  const u = await userRepo.findByEmail(email);
  if (!username) username = u?.username || 'user';
  if (u?.locale && isLocale(u.locale)) mailLocale = u.locale;

  try {
    await sendAuthEmail({
      to: email,
      kind,
      username,
      password: newPassword,
      magicUrl: `${publicOrigin(req)}/magic/${magic_token}`,
      locale: mailLocale,
    });
  } catch (e) {
    logger.error('recover: sendAuthEmail failed', { userId, error: (e as Error).message });
    // Не палим внутреннюю ошибку юзеру при /recover (anti-enumeration), но
    // и не пишем «ok» в логи — операция реально не завершилась.
    res.status(200).json({ ok: true });
    return;
  }

  logger.info('Recover/re-issue creds sent', { userId, email, kind });
  res.status(200).json({ ok: true });
}

export default router;
