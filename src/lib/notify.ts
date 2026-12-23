import type { Notification } from '@prisma/client';
import { prisma } from './prisma.js';
import { logger } from './logger.js';
import { pushEnabled, sendPushMessage } from './push.js';

/** Notification categories (mirrors notifications.notification_type in the schema). */
export type NotificationType =
  | 'message'
  | 'enquiry'
  | 'comment'
  | 'event_invite'
  | 'event_reminder'
  | 'event_update'
  | 'group_invite'
  | 'group_request'
  | 'group_post'
  | 'payment'
  | 'referral'
  | 'order_update'
  | 'booking_reminder'
  | 'review'
  | 'admin_email'
  | 'abuse_review'
  | 'profile_verified';

export interface NotificationContent {
  title: string;
  body?: string;
  type: NotificationType;
  entityType?: string;
  entityId?: number;
  /** What a member must be told only once: a second one with the same key is dropped. */
  dedupeKey?: string;
}

export interface EmitNotificationInput extends NotificationContent {
  userId: number;
}

/**
 * Creates an in-app notification and best-effort triggers a push send.
 * Never throws — a notification failure must not break the parent action.
 */
export async function emitNotification({ userId, ...content }: EmitNotificationInput) {
  return (await emitToMany([userId], content))[0] ?? null;
}

/** How many phones are being sent to at the same time. */
const PUSH_AT_ONCE = 10;

/** The same notification for several members (a group's, an event's). Never throws. */
export async function emitToMany(userIds: number[], content: NotificationContent): Promise<Notification[]> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return [];
  try {
    const created = await prisma.notification.createManyAndReturn({
      data: ids.map((userId) => ({
        userId,
        title: content.title,
        body: content.body,
        notificationType: content.type,
        entityType: content.entityType,
        entityId: content.entityId,
        dedupeKey: content.dedupeKey,
      })),
      skipDuplicates: true,
    });
    void pushAll(created);
    return created;
  } catch (err) {
    logger.error({ err }, 'emitNotification failed');
    return [];
  }
}

async function pushAll(notifications: Notification[]) {
  if (!pushEnabled()) return;
  for (let i = 0; i < notifications.length; i += PUSH_AT_ONCE) {
    await Promise.allSettled(notifications.slice(i, i + PUSH_AT_ONCE).map(sendPush));
  }
}

type AlertSwitch = 'alertMessages' | 'alertComments' | 'alertOrders' | 'alertPayments' | 'alertEvents' | 'alertGroups';

/** Which notification switch in the member's settings covers each kind (others always go). */
const ALERT_FOR: Partial<Record<string, AlertSwitch>> = {
  message: 'alertMessages',
  comment: 'alertComments',
  enquiry: 'alertOrders',
  order_update: 'alertOrders',
  booking_reminder: 'alertOrders',
  review: 'alertOrders',
  payment: 'alertPayments',
  event_invite: 'alertEvents',
  event_reminder: 'alertEvents',
  event_update: 'alertEvents',
  group_invite: 'alertGroups',
  group_request: 'alertGroups',
  group_post: 'alertGroups',
};

/** Anything that opens a chat follows "Messages", also when it began as an enquiry. */
const alertFor = (n: Notification) =>
  n.entityType === 'message' ? 'alertMessages' : ALERT_FOR[n.notificationType];

/**
 * On the phone, a newer notification with the same tag takes the older one's place: one line per
 * chat and per group instead of a pile. Opening the chat clears it by this tag (see the app's
 * `push_notifications.dart`).
 */
function trayTag(n: Notification): string | undefined {
  if (n.entityType === 'message') return `message-${n.entityId}`;
  return undefined;
}

/**
 * Sends the notification to the member's phones (Firebase Cloud Messaging), unless their
 * notification settings turn app notifications, or this kind, off. Phones whose token stopped
 * working are switched off; the notification is marked pushed once any phone took it.
 */
async function sendPush(notification: Notification): Promise<void> {
  const { id: notificationId, userId } = notification;
  const [devices, settings] = await Promise.all([
    prisma.userDevice.findMany({ where: { userId, isActive: true, deviceToken: { not: null } }, select: { id: true, deviceToken: true } }),
    prisma.profilePrivacySetting.findFirst({
      where: { profile: { userId } },
      select: {
        notifyApp: true,
        alertMessages: true,
        alertComments: true,
        alertOrders: true,
        alertPayments: true,
        alertEvents: true,
        alertGroups: true,
      },
    }),
  ]);
  if (devices.length === 0) return;
  if (settings && !settings.notifyApp) return;
  const alert = alertFor(notification);
  if (settings && alert && !settings[alert]) return;

  const unread = await prisma.notification.count({ where: { userId, isRead: false } });
  const data: Record<string, string> = {
    notificationId: String(notification.id),
    type: notification.notificationType,
    ...(notification.entityType ? { entityType: notification.entityType } : {}),
    ...(notification.entityId != null ? { entityId: String(notification.entityId) } : {}),
  };
  let delivered = false;
  for (const device of devices) {
    const result = await sendPushMessage({
      token: device.deviceToken!,
      title: notification.title,
      body: notification.body ?? undefined,
      data,
      badge: unread,
      tag: trayTag(notification),
    });
    if (result === 'sent') delivered = true;
    if (result === 'invalid_token') await prisma.userDevice.update({ where: { id: device.id }, data: { isActive: false } });
  }
  if (delivered) await prisma.notification.update({ where: { id: notificationId }, data: { isPushed: true } });
}
