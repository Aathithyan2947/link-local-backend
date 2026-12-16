/**
 * The app's emails: short, plain, and the same in HTML and text. Every one carries a code the
 * person asked for, so they say why it came and what to do if they didn't ask.
 */
const BRAND = '#0E7C4F';

const escape = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function layout(heading: string, paragraphs: string[], code: string, footer: string): string {
  const body = paragraphs.map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.5;color:#2F463A">${escape(p)}</p>`).join('');
  return `<!doctype html><html><body style="margin:0;padding:0;background:#F1F8F3">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F1F8F3;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:14px;padding:28px;font-family:Arial,Helvetica,sans-serif">
<tr><td>
<p style="margin:0 0 20px;font-size:20px;font-weight:bold;color:${BRAND}">LinkLocal</p>
<h1 style="margin:0 0 16px;font-size:20px;color:#0B3D2B">${escape(heading)}</h1>
${body}
<p style="margin:8px 0 20px;font-size:32px;letter-spacing:8px;font-weight:bold;color:#0B3D2B">${escape(code)}</p>
<p style="margin:0;font-size:13px;line-height:1.5;color:#4A6558">${escape(footer)}</p>
</td></tr></table>
<p style="margin:16px 0 0;font-size:12px;color:#4A6558;font-family:Arial,Helvetica,sans-serif">LinkLocal · <a href="https://linklocal.in" style="color:${BRAND}">linklocal.in</a> · support@linklocal.in</p>
</td></tr></table></body></html>`;
}

function codeEmail(opts: { subject: string; heading: string; lead: string; code: string; minutes: number; ignore: string }) {
  const expiry = `The code works for ${opts.minutes} minutes. Don't share it with anyone; LinkLocal will never ask for it.`;
  return {
    subject: opts.subject,
    html: layout(opts.heading, [opts.lead, expiry], opts.code, opts.ignore),
    text: `${opts.heading}\n\n${opts.lead}\n\n${opts.code}\n\n${expiry}\n\n${opts.ignore}\n\nLinkLocal · https://linklocal.in`,
  };
}

export const passwordResetEmail = (code: string, minutes: number) => ({
  tag: 'password_reset',
  ...codeEmail({
    subject: `${code} is your LinkLocal password reset code`,
    heading: 'Reset your password',
    lead: 'Enter this code in the LinkLocal app to set a new password:',
    code,
    minutes,
    ignore: "If you didn't ask to reset your password, you can ignore this email. Your password stays the same.",
  }),
});

export const signInCodeEmail = (code: string, minutes: number, purpose: 'login' | 'registration') => ({
  tag: purpose === 'login' ? 'sign_in' : 'sign_up',
  ...codeEmail({
    subject: `${code} is your LinkLocal ${purpose === 'login' ? 'sign-in' : 'sign-up'} code`,
    heading: purpose === 'login' ? 'Sign in to LinkLocal' : 'Welcome to LinkLocal',
    lead: `Enter this code in the LinkLocal app to ${purpose === 'login' ? 'sign in' : 'finish creating your account'}:`,
    code,
    minutes,
    ignore: "If this wasn't you, you can ignore this email. Nobody can sign in without the code.",
  }),
});

export const emailChangeEmail = (code: string, minutes: number) => ({
  tag: 'email_change',
  ...codeEmail({
    subject: `${code} is your LinkLocal email verification code`,
    heading: 'Confirm your email',
    lead: 'Enter this code in the LinkLocal app to use this email address on your account:',
    code,
    minutes,
    ignore: "If you didn't add this email to a LinkLocal account, you can ignore this email. It won't be added.",
  }),
});
