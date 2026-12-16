import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { env } from '../config/env.js';
import { logger } from './logger.js';

export interface Email {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** What kind of email, for SES metrics (letters, digits, _ and - only). */
  tag: string;
}

let ses: SESv2Client | undefined;

/**
 * Sends one email: through Amazon SES when EMAIL_MODE=ses (credentials from the server's AWS
 * role), otherwise into the server log. Returns whether it went out; never throws, so a mail
 * problem never breaks the request that triggered it.
 */
export async function sendEmail(email: Email): Promise<boolean> {
  if (env.EMAIL_MODE !== 'ses') {
    logger.info({ to: email.to, subject: email.subject, tag: email.tag }, `email (not sent, EMAIL_MODE=log): ${email.text}`);
    return false;
  }
  ses ??= new SESv2Client({ region: env.SES_REGION });
  try {
    const out = await ses.send(
      new SendEmailCommand({
        FromEmailAddress: env.EMAIL_FROM,
        ReplyToAddresses: [env.EMAIL_REPLY_TO],
        Destination: { ToAddresses: [email.to] },
        ConfigurationSetName: env.SES_CONFIGURATION_SET,
        EmailTags: [{ Name: 'type', Value: email.tag }],
        Content: {
          Simple: {
            Subject: { Data: email.subject, Charset: 'UTF-8' },
            Body: { Text: { Data: email.text, Charset: 'UTF-8' }, Html: { Data: email.html, Charset: 'UTF-8' } },
          },
        },
      }),
    );
    logger.info({ tag: email.tag, messageId: out.MessageId }, 'email sent');
    return true;
  } catch (err) {
    logger.error({ err, tag: email.tag }, 'email failed');
    return false;
  }
}
