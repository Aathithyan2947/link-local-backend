import { prisma } from './prisma.js';
import { logger } from './logger.js';
import { pushEnabled, sendPushMessage } from './push.js';

/** Notification categories (mirrors notifications.notification_type in the schema). */
export type NotificationType =
  | 'message'
  | 'enquiry'
  | 'event_invite'
  | 'group_invite'
  | 'event_reminder'
  | 'event_update'
  | 'payment'
  | 'referral'
  | 'order_update'
  | 'admin_email'
  | 'abuse_review'
  | 'profile_verified';

export interface EmitNotificationInput {
  userId: number;
  title: string;
  body?: string;
  type: NotificationType;
  entityType?: string;
  entityId?: number;
}

/**
 * Creates an in-app notification and best-effort triggers a push send.
 * Never throws — a notification failure must not break the parent action.
 */
export async function emitNotification(input: EmitNotificationInput) {
  try {
    const notification = await prisma.notification.create({
      data: {
        userId: input.userId,
        title: input.title,
        body: input.body,
        notificationType: input.type,
        entityType: input.entityType,
        entityId: input.entityId,
      },
    });
    void sendPush(notification.id, input.userId).catch(() => {});
    return notification;
  } catch (err) {
    logger.error({ err }, 'emitNotification failed');
    return null;
  }
}

/** Which notification switch in the member's settings covers each kind (others always go). */
const ALERT_FOR: Partial<Record<string, 'alertMessages' | 'alertOrders' | 'alertPayments'>> = {
  message: 'alertMessages',
  enquiry: 'alertOrders',
  order_update: 'alertOrders',
  payment: 'alertPayments',
};

/**
 * Sends the notification to the member's phones (Firebase Cloud Messaging), unless their
 * notification settings turn app notifications, or this kind, off. Phones whose token stopped
 * working are switched off; the notification is marked pushed once any phone took it.
 */
async function sendPush(notificationId: number, userId: number): Promise<void> {
  if (!pushEnabled()) return;
  const [notification, devices, settings] = await Promise.all([
    prisma.notification.findUnique({ where: { id: notificationId } }),
    prisma.userDevice.findMany({ where: { userId, isActive: true, deviceToken: { not: null } }, select: { id: true, deviceToken: true } }),
    prisma.profilePrivacySetting.findFirst({
      where: { profile: { userId } },
      select: { notifyApp: true, alertMessages: true, alertOrders: true, alertPayments: true },
    }),
  ]);
  if (!notification || devices.length === 0) return;
  if (settings && !settings.notifyApp) return;
  const alert = ALERT_FOR[notification.notificationType];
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
    });
    if (result === 'sent') delivered = true;
    if (result === 'invalid_token') await prisma.userDevice.update({ where: { id: device.id }, data: { isActive: false } });
  }
  if (delivered) await prisma.notification.update({ where: { id: notificationId }, data: { isPushed: true } });
}
