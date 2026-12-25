/**
 * /api/security — the confirmation step of the anti-clone guard (guard.ts) and
 * the honeypot behind the hidden «export» link. These routes are never guarded.
 */
import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { apiKeyAuth } from '../middleware/auth';
import { userRepo } from '../../database/repositories/userRepo';
import {
  antiCloneMode, challengeStatus, isGuardedAccount, recordTrap, sendChallengeCode, verifyChallengeCode,
} from '../../security/antiClone/guard';
import { isImpersonationProof, readTrapToken, trapToken } from '../../security/antiClone/tokens';
import { logger } from '../../utils/logger';

const router = Router();

router.use(rateLimit({
  windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Слишком много запросов подряд. Подождите немного' },
}));
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

router.get('/check', apiKeyAuth, (req: Request, res: Response) => {
  const user = req.user!;
  const guarded = isGuardedAccount(user)
    && !isImpersonationProof(req.headers['x-impersonation-proof'], user.id);
  res.json({
    ...(guarded ? challengeStatus(user.id) : { required: false }),
    ...(guarded ? { trapUrl: `/api/security/full-export?t=${trapToken(user.id)}` } : {}),
  });
});

router.post('/check/send', apiKeyAuth, async (req: Request, res: Response) => {
  if (antiCloneMode() !== 'enforce') { res.json({ required: false }); return; }
  const reply = await sendChallengeCode(req.user!);
  res.status(reply.status).json(reply.body);
});

router.post('/check/verify', apiKeyAuth, (req: Request, res: Response) => {
  const reply = verifyChallengeCode(req.user!.id, req.body?.code);
  res.status(reply.status).json(reply.body);
});

// The honeypot: the hidden link in the app shell, or a crawler guessing the path.
router.get('/full-export', async (req: Request, res: Response) => {
  try {
    const key = req.headers['x-api-key'];
    const tokenUser = readTrapToken(req.query.t);
    const user = typeof key === 'string' ? await userRepo.findByApiKey(key)
      : tokenUser !== null ? await userRepo.findById(tokenUser) : undefined;
    if (user && isGuardedAccount(user)) recordTrap(user.id, req);
    else logger.info('anti-clone: hidden export link requested without an account', { ip: req.ip });
  } catch (err) {
    logger.warn('anti-clone: honeypot failed', { error: (err as Error).message });
  }
  res.status(404).json({ error: 'Не найдено' });
});

export default router;
