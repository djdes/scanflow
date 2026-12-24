import { ROOT_SUPERADMIN_EMAIL } from './seedAdmin';

/** Логины, которые публичная регистрация не выдаёт: по ним сервер назначает права. */
const RESERVED_USERNAMES = new Set(['admin', 'administrator', 'root', 'superadmin']);

export function isReservedUsername(username: string): boolean {
  return RESERVED_USERNAMES.has(username.trim().toLowerCase());
}

/** Адрес администратора площадки: обычные аккаунты его занять не могут. */
export function isReservedEmail(email: string): boolean {
  return email.trim().toLowerCase() === ROOT_SUPERADMIN_EMAIL;
}
