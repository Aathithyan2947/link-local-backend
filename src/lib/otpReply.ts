import { env } from '../config/env.js';

/**
 * The `devOtp` part of a code request's reply: the code itself, for testing, only where it
 * isn't really delivered. A code sent by email never comes back once emails go out (SES), so
 * the inbox is the only way to get it. Mobile codes (no SMS provider yet) come back outside
 * production, or in production with EXPOSE_OTP=true.
 */
export function devOtpReply(code: string, sentBy: 'email' | 'none'): { devOtp?: string } {
  if (sentBy === 'email' && env.EMAIL_MODE === 'ses') return {};
  return env.isProd && !env.exposeOtp ? {} : { devOtp: code };
}
