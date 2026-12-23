import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { ApiError } from '../../utils/ApiError.js';
import { bumpUserStats } from '../../lib/stats.js';
import { emitNotification } from '../../lib/notify.js';
import { assertCanSharePost, postPreviews } from '../feed/feed.service.js';

const person = { select: { id: true, profile: { select: { name: true, photoUrl: true } } } };

/** Stable conversation key for a pair of users (order-independent). */
function convId(a: number, b: number): string {
  return [a, b].sort((x, y) => x - y).join('-');
}

/** Whether [me] has blocked [other], and whether [other] has blocked [me]. Any block row
 *  (whatever its scope) stops messaging both ways. */
export async function blockBetween(me: number, other: number) {
  const rows = await prisma.blockedUser.findMany({
    where: {
      OR: [
        { blockerId: me, blockedId: other },
        { blockerId: other, blockedId: me },
      ],
    },
    select: { blockerId: true },
  });
  return {
    blockedByMe: rows.some((r) => r.blockerId === me),
    blockedByThem: rows.some((r) => r.blockerId === other),
  };
}

export interface SendMessageInput {
  receiverId: number;
  content: string;
  messageType?: 'direct' | 'enquiry';
  entityType?: string;
  entityId?: number;
  /** The phone's own id for this message (see `Message.clientId`). */
  clientId?: string;
}

const withPeople = { sender: person, receiver: person };

/** The message this phone already sent under [clientId]: its reply got lost, so it asks again. */
const alreadySent = (senderId: number, clientId: string) =>
  prisma.message.findUnique({ where: { senderId_clientId: { senderId, clientId } }, include: withPeople });

export async function sendMessage(senderId: number, data: SendMessageInput) {
  if (data.receiverId === senderId) throw ApiError.badRequest('You cannot message yourself');
  if (data.clientId) {
    const sent = await alreadySent(senderId, data.clientId);
    if (sent) return sent;
  }
  const receiver = await prisma.user.findUnique({ where: { id: data.receiverId }, select: { id: true } });
  if (!receiver) throw ApiError.notFound('This person is no longer on Link Local');
  // Nothing is saved or notified across a block, in either direction. Being blocked isn't
  // revealed: that side just can't message.
  const block = await blockBetween(senderId, data.receiverId);
  if (block.blockedByMe) throw ApiError.forbidden("You've blocked this person. Unblock them to send messages.");
  if (block.blockedByThem) throw ApiError.forbidden("You can't message this person.");
  // A shared post must be a real post the sender may share.
  if (data.entityType === 'post') {
    if (!data.entityId) throw ApiError.badRequest("This post isn't available any more.");
    await assertCanSharePost(data.entityId, senderId);
  }
  // A shared event must still be listed (BUG-100: events share into chats like posts).
  if (data.entityType === 'event') {
    if (!data.entityId) throw ApiError.badRequest("This event isn't available any more.");
    const event = await prisma.event.findUnique({ where: { id: data.entityId }, select: { isActive: true } });
    if (!event?.isActive) throw ApiError.notFound('This event is no longer available');
  }

  const create = () => prisma.message.create({
    data: {
      senderId,
      receiverId: data.receiverId,
      messageType: data.messageType ?? 'direct',
      content: data.content,
      entityType: data.entityType,
      entityId: data.entityId,
      conversationId: convId(senderId, data.receiverId),
      enquiryStatus: data.messageType === 'enquiry' ? 'pending' : undefined,
      clientId: data.clientId,
    },
    include: withPeople,
  });
  let message: Awaited<ReturnType<typeof create>>;
  try {
    message = await create();
  } catch (err) {
    // Both tries arrived at the same moment: the other one made it.
    if (!data.clientId || !(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') throw err;
    const sent = await alreadySent(senderId, data.clientId);
    if (!sent) throw err;
    return sent;
  }
  await bumpUserStats(senderId, { messagesSent: 1 });
  // Say who it's from, so the inbox reads "New message from Asha" rather than a bare title.
  const from = message.sender.profile?.name?.trim();
  await emitNotification({
    userId: data.receiverId,
    title: `${data.messageType === 'enquiry' ? 'New enquiry' : 'New message'}${from ? ` from ${from}` : ''}`,
    body: data.content.slice(0, 80),
    type: data.messageType === 'enquiry' ? 'enquiry' : 'message',
    entityType: 'message',
    entityId: senderId,
  });
  return message;
}

interface ConversationRow {
  other_id: number;
  content: string;
  created_at: Date;
  unread: number;
}

/** One row per conversation: the other person, last message, unread count, and whether the
 *  member has blocked them (the history stays; the app marks the row). */
export async function listConversations(userId: number) {
  const [rows, blocks] = await Promise.all([
    prisma.$queryRaw<ConversationRow[]>`
      SELECT DISTINCT ON (other_id) other_id, content, created_at,
             (count(*) FILTER (WHERE unread) OVER (PARTITION BY other_id))::int AS unread
      FROM (
        SELECT id, content, created_at,
               CASE WHEN sender_id = ${userId} THEN receiver_id ELSE sender_id END AS other_id,
               receiver_id = ${userId} AND NOT is_read AS unread
        FROM messages
        WHERE sender_id = ${userId} OR receiver_id = ${userId}
      ) mine
      ORDER BY other_id, created_at DESC, id DESC`,
    prisma.blockedUser.findMany({ where: { blockerId: userId }, select: { blockedId: true } }),
  ]);
  const people = await prisma.user.findMany({ where: { id: { in: rows.map((r) => r.other_id) } }, ...person });
  const byId = new Map(people.map((p) => [p.id, p]));
  const blocked = new Set(blocks.map((b) => b.blockedId));
  return rows
    .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
    .map((r) => ({
      conversationId: convId(userId, r.other_id),
      other: byId.get(r.other_id)!,
      lastMessage: r.content,
      lastAt: r.created_at,
      unread: r.unread,
      blockedByMe: blocked.has(r.other_id),
    }));
}

export interface ThreadPage {
  /** Older messages than this one. */
  before?: number;
  /** Only messages newer than this one. */
  after?: number;
  limit?: number;
}

/**
 * The chat with another user, oldest message first; reading it marks what they sent as read,
 * and clears its notifications. The app asks for the newest [limit], then what's new `after` the
 * last one it has, and older ones (`before`) as the member scrolls up; `hasMore` says whether
 * there is more that way. Without any of these it's the whole chat (older app builds). The
 * history stays readable across a block; the flags tell the app to replace the composer.
 */
export async function getThread(userId: number, otherUserId: number, page: ThreadPage = {}) {
  const conversationId = convId(userId, otherUserId);
  const { before, after } = page;
  const limit = page.limit ?? (before !== undefined || after !== undefined ? 50 : undefined);
  const newestFirst = after === undefined;
  const [other, found, block] = await Promise.all([
    prisma.user.findUnique({ where: { id: otherUserId }, ...person }),
    prisma.message.findMany({
      where: { conversationId, ...(after !== undefined ? { id: { gt: after } } : before !== undefined ? { id: { lt: before } } : {}) },
      orderBy: { id: newestFirst ? 'desc' : 'asc' },
      take: limit === undefined ? undefined : limit + 1,
    }),
    blockBetween(userId, otherUserId),
  ]);
  if (!other) throw ApiError.notFound('This person is no longer on Link Local');
  const hasMore = limit !== undefined && found.length > limit;
  const messages = hasMore ? found.slice(0, limit) : found;
  if (newestFirst) messages.reverse();
  // Opening the chat, or something new from them while it's open. (Checking for new messages
  // every few seconds writes nothing.)
  const opening = after === undefined && before === undefined;
  const arrived = after !== undefined && messages.some((m) => m.receiverId === userId && !m.isRead);
  if (opening || arrived) await markChatRead(userId, otherUserId, conversationId);
  // Shared posts and events come with what the chat shows of them, one query each.
  const idsOf = (type: string) => messages.filter((m) => m.entityType === type && m.entityId != null).map((m) => m.entityId!);
  const [posts, events] = await Promise.all([postPreviews(idsOf('post')), eventPreviews(idsOf('event'))]);
  const withPreviews = messages.map((m) => {
    if (m.entityId == null) return m;
    if (m.entityType === 'post') return { ...m, post: posts.get(m.entityId) ?? null };
    if (m.entityType === 'event') return { ...m, event: events.get(m.entityId) ?? null };
    return m;
  });
  return { other, messages: withPreviews, hasMore, ...block };
}

/** Everything [otherUserId] sent is read, and so are the notifications that said so. */
async function markChatRead(userId: number, otherUserId: number, conversationId: string) {
  await Promise.all([
    prisma.message.updateMany({ where: { conversationId, receiverId: userId, isRead: false }, data: { isRead: true } }),
    prisma.notification.updateMany({
      where: { userId, isRead: false, entityType: 'message', entityId: otherUserId },
      data: { isRead: true },
    }),
  ]);
}

/** What a chat shows of a shared event: enough for a card that opens it. A removed event stays
 *  in the map with `isActive: false`, so the chat can say it's gone. */
async function eventPreviews(eventIds: number[]) {
  if (eventIds.length === 0) return new Map<number, never>();
  const events = await prisma.event.findMany({
    where: { id: { in: [...new Set(eventIds)] } },
    select: {
      id: true,
      title: true,
      date: true,
      startTime: true,
      mode: true,
      location: true,
      photoUrl: true,
      isActive: true,
      creator: { select: { profile: { select: { name: true } } } },
    },
  });
  return new Map(
    events.map((e) => [
      e.id,
      {
        id: e.id,
        title: e.title,
        date: e.date,
        startTime: e.startTime,
        mode: e.mode,
        location: e.location,
        photoUrl: e.photoUrl,
        isActive: e.isActive,
        hostName: e.creator.profile?.name ?? 'Member',
      },
    ]),
  );
}

export async function unreadCount(userId: number) {
  const count = await prisma.message.count({ where: { receiverId: userId, isRead: false } });
  return { count };
}
