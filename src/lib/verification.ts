import { prisma } from './prisma.js';
import { emitNotification } from './notify.js';

/** Which of these members are verified now; asked before a decision, to tell only who it changes. */
export async function verifiedAmong(userIds: number[]): Promise<Set<number>> {
  const rows = await prisma.user.findMany({ where: { id: { in: userIds }, isVerified: true }, select: { id: true } });
  return new Set(rows.map((r) => r.id));
}

/** Tells a member their address was approved. A tap opens their address proof. */
export const tellApproved = (userId: number) =>
  emitNotification({
    userId,
    title: "You're verified",
    body: 'Your address was approved. Neighbours now see you as a verified member.',
    type: 'profile_verified',
    entityType: 'address_proof',
    entityId: userId,
  });

/** Tells a member their address proof wasn't accepted, and why when the admin said so. */
export const tellRejected = (userId: number, reason?: string | null) =>
  emitNotification({
    userId,
    title: "Your address proof wasn't accepted",
    body: `${reason?.trim() ? `${reason.trim().replace(/\.?$/, '.')} ` : ''}Please upload a clear photo or PDF that shows your name and address.`,
    type: 'profile_verified',
    entityType: 'address_proof',
    entityId: userId,
  });
