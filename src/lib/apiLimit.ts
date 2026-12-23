import type { Request } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { verifyAccessToken } from '../utils/jwt.js';

/**
 * Who a request counts against: the signed-in account, or the network address when there is none.
 * Mobile networks put many phones behind one address, so counting everyone by address let a few
 * open chats (about 300 requests each in 15 minutes) use up the limit for all of them. The token
 * must be genuine; otherwise made-up ones would each get their own allowance.
 */
function callerKey(req: Request): string {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) {
    try {
      const { principal, sub } = verifyAccessToken(header.slice(7));
      return `${principal}:${sub}`;
    } catch {
      // expired or not ours: counted by address
    }
  }
  return `ip:${ipKeyGenerator(req.ip ?? '')}`;
}

/** Every API request: 1000 per account (or per address when signed out) per 15 minutes. */
export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 1000,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: callerKey,
  message: { success: false, message: 'Too many requests. Please wait a few minutes and try again.' },
});
