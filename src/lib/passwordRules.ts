import { z } from 'zod';

/** What [p] still needs, in the order the message lists it; empty when it's acceptable. */
function missing(p: string): string[] {
  return [
    p.length < 8 && '8+ characters',
    !/[A-Z]/.test(p) && 'an uppercase letter',
    !/[a-z]/.test(p) && 'a lowercase letter',
    !/[0-9]/.test(p) && 'a number',
    !/[^A-Za-z0-9]/.test(p) && 'a symbol',
  ].filter((m): m is string => !!m);
}

/**
 * Strong password policy: 8+ characters with an uppercase letter, a lowercase letter, a number
 * and a symbol. Sign-up, password reset and Change Password all use it. A failing password gets
 * ONE message naming everything it still needs ("Password needs 8+ characters, an uppercase
 * letter and a symbol"), the same text the app shows (`PasswordRules` in password_rules.dart).
 */
export const passwordField = z.string().superRefine((p, ctx) => {
  if (p.length > 72) {
    ctx.addIssue({ code: 'custom', message: 'Password can be at most 72 characters' });
    return;
  }
  const needs = missing(p);
  if (!needs.length) return;
  const list = needs.length === 1 ? needs[0] : `${needs.slice(0, -1).join(', ')} and ${needs[needs.length - 1]}`;
  ctx.addIssue({ code: 'custom', message: `Password needs ${list}` });
});
