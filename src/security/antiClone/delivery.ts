/**
 * Where the confirmation code goes (account e-mail, otherwise the linked
 * Telegram) and the alert to the platform owner. Nothing here throws.
 */
import { userRepo } from '../../database/repositories/userRepo';
import { sendErrorEmail, sendNotification, smtpConfigured } from '../../utils/mailer';
import { sendMessage } from '../../notifications/telegram/telegramClient';
import { parseValidChatIds } from '../../notifications/telegram/chatIds';
import { sendOwnerAlert } from '../../services/ownerAlerts';
import { logger } from '../../utils/logger';

export interface CodeChannel {
  channel: 'email' | 'telegram';
  hint: string;
}

export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  return at > 0 ? `${email.slice(0, 1)}***${email.slice(at)}` : '***';
}

export async function pickChannel(user: { id: number; email?: string | null }): Promise<CodeChannel | null> {
  const email = (user.email || '').trim();
  if (email && smtpConfigured()) return { channel: 'email', hint: maskEmail(email) };
  const telegram = await userRepo.getTelegramConfig(user.id);
  if (telegram?.bot_token && parseValidChatIds(telegram.chat_id).length) {
    return { channel: 'telegram', hint: 'Telegram' };
  }
  return null;
}

export async function sendCode(userId: number, channel: CodeChannel['channel'], code: string): Promise<boolean> {
  try {
    if (channel === 'email') {
      const user = await userRepo.findById(userId);
      const email = (user?.email || '').trim();
      if (!email) return false;
      // The code stays out of the subject: the mailer writes subjects to the log.
      await sendNotification(email, 'Код подтверждения', `
        <p>Мы заметили необычную активность в вашем кабинете ScanFlow.</p>
        <p>Код подтверждения: <b style="font-size:24px;letter-spacing:4px">${code}</b></p>
        <p>Он действует 10 минут. Если это были не вы, смените пароль в профиле.</p>`);
      return true;
    }
    const telegram = await userRepo.getTelegramConfig(userId);
    const chatIds = parseValidChatIds(telegram?.chat_id);
    if (!telegram?.bot_token || !chatIds.length) return false;
    let delivered = false;
    for (const chatId of chatIds) {
      try {
        await sendMessage(telegram.bot_token, chatId,
          `ScanFlow: код подтверждения ${code}. Действует 10 минут. Если это были не вы, смените пароль.`);
        delivered = true;
      } catch (err) {
        logger.warn('anti-clone: Telegram code not delivered to a chat', { userId, error: (err as Error).message });
      }
    }
    return delivered;
  } catch (err) {
    logger.warn('anti-clone: code not delivered', { userId, channel, error: (err as Error).message });
    return false;
  }
}

/** Telegram of every platform admin, or MAIL_TO when none is reachable. */
export async function alertPlatformOwner(kind: string, text: string): Promise<void> {
  try {
    const admins = (await userRepo.listAll()).filter(u => u.role === 'admin' || u.is_superadmin);
    let delivered = false;
    for (const admin of admins) delivered = (await sendOwnerAlert(admin.id, kind, text, 24)) || delivered;
    if (!delivered) await sendErrorEmail('Защита от копирования', text);
  } catch (err) {
    logger.warn('anti-clone: owner alert failed', { kind, error: (err as Error).message });
  }
}
