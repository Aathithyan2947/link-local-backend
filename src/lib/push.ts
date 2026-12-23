import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { AwsClient, GoogleAuth, type AuthClient } from 'google-auth-library';
import { env } from '../config/env.js';
import { logger } from './logger.js';

/**
 * Firebase Cloud Messaging (HTTP v1). On AWS the API signs in to Google without any key: Google's
 * workload identity federation trusts the ECS task role and lets it act as the project's Firebase
 * service account (FCM_CREDENTIALS holds that public config). The access token is cached by the
 * client and refreshed before it expires.
 */

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

let client: Promise<AuthClient | null> | undefined;

function authClient(): Promise<AuthClient | null> {
  client ??= makeClient();
  return client;
}

async function makeClient(): Promise<AuthClient | null> {
  if (!env.FCM_CREDENTIALS) return null;
  const config = JSON.parse(env.FCM_CREDENTIALS) as Record<string, unknown> & {
    type?: string;
    credential_source?: { environment_id?: string };
  };
  if (config.type === 'external_account' && config.credential_source?.environment_id?.startsWith('aws')) {
    // google-auth-library reads AWS keys from EC2 metadata, which ECS doesn't serve: hand it the
    // task role's credentials from the AWS SDK instead.
    const aws = fromNodeProviderChain();
    const { credential_source: _ignored, ...rest } = config;
    const awsClient = new AwsClient({
      ...(rest as unknown as ConstructorParameters<typeof AwsClient>[0]),
      aws_security_credentials_supplier: {
        getAwsRegion: async () => env.MEDIA_REGION,
        getAwsSecurityCredentials: async () => {
          const c = await aws();
          return { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, token: c.sessionToken };
        },
      },
    });
    awsClient.scopes = [SCOPE];
    return awsClient;
  }
  // A service-account key, or any other credential Google's library understands.
  return new GoogleAuth({ credentials: config as never, scopes: [SCOPE] }).getClient();
}

export function pushEnabled(): boolean {
  return !!env.FCM_CREDENTIALS;
}

export interface PushMessage {
  token: string;
  title: string;
  body?: string;
  /** Delivered to the app with the tap: notificationId, entityType, entityId, type. */
  data: Record<string, string>;
  /** The app icon badge on iOS: the unread count. */
  badge?: number;
  /** Android: replaces the notification still showing with the same tag. */
  tag?: string;
}

export type PushResult = 'sent' | 'invalid_token' | 'failed';

/** Sends one notification to one device. Never throws. */
export async function sendPushMessage(m: PushMessage): Promise<PushResult> {
  try {
    const auth = await authClient();
    if (!auth) return 'failed';
    const { token } = await auth.getAccessToken();
    const res = await fetch(`${env.FCM_API_BASE}/v1/projects/${env.FCM_PROJECT_ID}/messages:send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: {
          token: m.token,
          notification: { title: m.title, ...(m.body ? { body: m.body } : {}) },
          data: m.data,
          android: {
            priority: 'HIGH',
            notification: { channel_id: 'linklocal_default', icon: 'ic_stat_linklocal', color: '#0E7C4F', ...(m.tag ? { tag: m.tag } : {}) },
          },
          apns: { payload: { aps: { sound: 'default', ...(m.tag ? { 'thread-id': m.tag } : {}), ...(m.badge !== undefined ? { badge: m.badge } : {}) } } },
        },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return 'sent';
    const err = (await res.json().catch(() => ({}))) as { error?: { status?: string; message?: string; details?: { errorCode?: string }[] } };
    const code = err.error?.details?.find((d) => d.errorCode)?.errorCode ?? err.error?.status;
    // The app was uninstalled or the token rotated: stop sending to it.
    if (res.status === 404 || code === 'UNREGISTERED' || (code === 'INVALID_ARGUMENT' && /token/i.test(err.error?.message ?? ''))) {
      return 'invalid_token';
    }
    logger.error({ status: res.status, code, message: err.error?.message }, 'fcm send failed');
    return 'failed';
  } catch (err) {
    logger.error({ err }, 'fcm send failed');
    return 'failed';
  }
}
