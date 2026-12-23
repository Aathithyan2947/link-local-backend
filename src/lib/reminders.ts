import { prisma } from './prisma.js';
import { env } from '../config/env.js';
import { eventStartsAt } from './eventTiming.js';
import { logger } from './logger.js';
import { emitNotification } from './notify.js';

/**
 * Reminders: an event or a confirmed booking the day before, and an accepted booking that is
 * still unpaid. Checked every few minutes; each is sent once per member (`dedupeKey`), however
 * often this runs and on however many servers. An event moved to another time reminds again.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const CHECK_EVERY = 5 * MINUTE;

/** Without a start time, the day's reminder goes as if it started at 9 in the morning. */
const NINE = new Date(Date.UTC(1970, 0, 1, 9));

/** The calendar day in India, as a number, to tell today from tomorrow. */
const dayInIndia = (at: Date) => Math.floor((at.getTime() + 330 * MINUTE) / DAY);

/** "tomorrow at 6:00 pm", "today" (no start time): when something within a day starts. */
function whenWords(startsAt: Date, startTime: Date | null, now: Date): string {
  const day = dayInIndia(startsAt) === dayInIndia(now) ? 'today' : 'tomorrow';
  if (!startTime) return day;
  const h = startTime.getUTCHours();
  const m = String(startTime.getUTCMinutes()).padStart(2, '0');
  return `${day} at ${h % 12 || 12}:${m} ${h < 12 ? 'am' : 'pm'}`;
}

/** Due a day before; for someone who signed up later than that, two hours before. */
function reminderDue(startsAt: Date, signedUpAt: Date, now: Date): boolean {
  const lead = signedUpAt.getTime() <= startsAt.getTime() - DAY ? DAY : 2 * HOUR;
  const from = startsAt.getTime() - lead;
  return now < startsAt && now.getTime() >= from && signedUpAt.getTime() <= from;
}

/** The dates (stored as UTC midnights) anything starting within a day of [now] can have. */
const datesNear = (now: Date) => ({ gte: new Date(now.getTime() - DAY), lte: new Date(now.getTime() + 2 * DAY) });

async function remindEvents(now: Date): Promise<number> {
  const events = await prisma.event.findMany({
    where: { isActive: true, date: datesNear(now) },
    select: {
      id: true,
      title: true,
      date: true,
      startTime: true,
      creatorId: true,
      createdAt: true,
      attendees: { where: { status: 'joined' }, select: { userId: true, joinedAt: true } },
    },
  });
  let sent = 0;
  for (const e of events) {
    const startsAt = eventStartsAt(e.date, e.startTime ?? NINE);
    const people = [{ userId: e.creatorId, joinedAt: e.createdAt }, ...e.attendees];
    for (const { userId, joinedAt } of people) {
      if (!reminderDue(startsAt, joinedAt, now)) continue;
      const made = await emitNotification({
        userId,
        title: userId === e.creatorId ? 'Your event is coming up' : 'Event reminder',
        body: `"${e.title}" is ${whenWords(startsAt, e.startTime, now)}.`,
        type: 'event_reminder',
        entityType: 'event',
        entityId: e.id,
        dedupeKey: `event_reminder:${e.id}:${startsAt.toISOString()}`,
      });
      if (made) sent++;
    }
  }
  return sent;
}

const personName = { select: { name: true } };

async function remindBookings(now: Date): Promise<number> {
  const slots = await prisma.spScheduleSlot.findMany({
    where: { slotDate: datesNear(now), order: { status: { in: ['confirmed', 'in_progress'] } } },
    select: {
      slotDate: true,
      startTime: true,
      order: {
        select: {
          id: true,
          buyerId: true,
          placedAt: true,
          confirmedAt: true,
          buyer: { select: { profile: personName } },
          spProfile: { select: { userId: true, name: true } },
        },
      },
    },
  });
  let sent = 0;
  for (const { slotDate, startTime, order } of slots) {
    if (!order) continue;
    const startsAt = eventStartsAt(slotDate, startTime);
    if (!reminderDue(startsAt, order.confirmedAt ?? order.placedAt, now)) continue;
    const when = whenWords(startsAt, startTime, now);
    const both = [
      { userId: order.buyerId, body: `Your booking with ${order.spProfile.name} is ${when}.` },
      { userId: order.spProfile.userId, body: `Your booking with ${order.buyer.profile?.name ?? 'a member'} is ${when}.` },
    ];
    for (const { userId, body } of both) {
      const made = await emitNotification({
        userId,
        title: 'Booking reminder',
        body,
        type: 'booking_reminder',
        entityType: 'order',
        entityId: order.id,
        dedupeKey: `booking_reminder:${order.id}:${startsAt.toISOString()}`,
      });
      if (made) sent++;
    }
  }
  return sent;
}

/** A booking the provider accepted confirms only once it's paid: remind the buyer, once, a day
 *  after it was accepted, or sooner when the appointment is close. */
async function remindToPay(now: Date): Promise<number> {
  const orders = await prisma.order.findMany({
    where: { orderKind: 'booking', status: 'accepted', acceptedAt: { gte: new Date(now.getTime() - 3 * DAY), lte: new Date(now.getTime() - HOUR) } },
    select: {
      id: true,
      buyerId: true,
      acceptedAt: true,
      spProfile: { select: { name: true } },
      slotBookings: { select: { slotDate: true, startTime: true }, orderBy: [{ slotDate: 'asc' }, { startTime: 'asc' }], take: 1 },
    },
  });
  let sent = 0;
  for (const o of orders) {
    const slot = o.slotBookings[0];
    const startsAt = slot ? eventStartsAt(slot.slotDate, slot.startTime) : null;
    if (startsAt && startsAt <= now) continue;
    const accepted = o.acceptedAt!.getTime();
    const due = Math.min(accepted + DAY, startsAt ? startsAt.getTime() - DAY : Infinity);
    if (now.getTime() < due) continue;
    const made = await emitNotification({
      userId: o.buyerId,
      title: 'Pay to confirm your booking',
      body: `${o.spProfile.name} accepted your booking. It's confirmed once you pay.`,
      type: 'payment',
      entityType: 'order',
      entityId: o.id,
      dedupeKey: `pay_reminder:${o.id}`,
    });
    if (made) sent++;
  }
  return sent;
}

/** Sends every reminder that is due and wasn't sent yet. */
export async function sendReminders(now = new Date()) {
  return { events: await remindEvents(now), bookings: await remindBookings(now), toPay: await remindToPay(now) };
}

export function startReminders() {
  if (!env.isProd) return;
  const run = async () => {
    try {
      const sent = await sendReminders();
      if (sent.events || sent.bookings || sent.toPay) logger.info(sent, 'reminders sent');
    } catch (err) {
      logger.error({ err }, 'sending reminders failed');
    }
  };
  setInterval(run, CHECK_EVERY).unref();
  setTimeout(run, MINUTE).unref();
}
