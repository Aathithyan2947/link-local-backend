import type { Event } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { assertProfileVisible, visibleProfileWhere } from '../../lib/profileVisibility.js';
import {
  areaAndCityOnly,
  providerLocationInclude,
  viewerCoords,
  withPublicLocation,
} from '../../lib/providerLocation.js';
import {
  eventEndsAt,
  eventStartsAt,
  formatEventWhen,
  hasEventEnded,
  hasEventStarted,
  todayInIndia,
  withViewerEventState,
} from '../../lib/eventTiming.js';
import { fieldError } from '../../lib/contentLimits.js';
import { deleteMedia as destroyByUrl } from '../../lib/storage.js';
import { ApiError } from '../../utils/ApiError.js';
import { buildMeta, type PaginationParams, toPrismaPagination } from '../../utils/pagination.js';
import {
  resolveUserScopeContext,
  sanitizeAreaOverride,
  listAddressFilter,
  type HomeScope,
} from '../home/home.service.js';
import { bumpUserStats } from '../../lib/stats.js';
import { logger } from '../../lib/logger.js';
import { emitNotification, emitToMany } from '../../lib/notify.js';
import { mockCharge } from '../../lib/payments.js';
import { refundEntityPayments } from '../payments/payments.service.js';
import { decorateDiscussions } from '../feed/feed.service.js';
import { resolveCoupon, redeemCoupon } from '../../lib/coupons.js';
import { computeOpenSlots } from '../../lib/slots.js';
import { resolveProviderKind, resolveProviderFeatures } from '../../lib/providerKind.js';
import { getCustomFieldsForProfile } from '../../lib/customFields.js';
import { providerPlaceWhere, providerReach, servingFirstPage, type ProviderReach } from '../../lib/serviceAreas.js';
import { round1, eventRatingMap, eventSeriesId, spRatingMap } from '../../lib/ratings.js';
import { assertAudienceFits, audienceWhere, memberPlace, type Audience } from '../../lib/audience.js';

/** Open, bookable slots for an SP (for the resident's schedule view + checkout). */
export async function getServiceProviderSlots(id: number, from?: string, days?: number) {
  return computeOpenSlots(id, from, days);
}

/** Parses an ISO date/time string into a Date, or null. Used for @db.Time/@db.Date. */
function parseDate(v: string | undefined | null): Date | null {
  if (!v) return null;
  // Accept "HH:mm" for time-only fields as well as full ISO strings.
  const iso = /^\d{2}:\d{2}(:\d{2})?$/.test(v) ? `1970-01-01T${v.length === 5 ? v + ':00' : v}.000Z` : v;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

const eventCardInclude = {
  creator: { select: { id: true, profile: { select: { name: true, photoUrl: true } } } },
  _count: { select: { attendees: true } },
};

export interface CreateEventInput {
  audience?: Audience;
  title: string;
  description?: string;
  photoUrl?: string;
  date: string;
  startTime?: string;
  durationMinutes?: number;
  mode: 'online' | 'offline';
  location?: string;
  onlineLink?: string;
  latitude?: number | null;
  longitude?: number | null;
  googlePlaceId?: string | null;
  isPrivate?: boolean;
  isPaid?: boolean;
  price?: number;
  maxAttendees?: number;
  eligibilityMinAge?: number;
  eligibilityGender?: 'all' | 'male' | 'female';
  allowCloning?: boolean;
  adminApprovalNeeded?: boolean;
  rawMaterials?: string[];
}

// ── Events / Workshops ───────────────────────────────────────
export async function listEvents(
  userId: number,
  params: PaginationParams & { q?: string; scope?: HomeScope; areaId?: number; areaIds?: number[]; upcoming?: boolean },
) {
  const ctx = await resolveUserScopeContext(userId);
  const addressFilter = await listAddressFilter(params.scope ?? 'city', ctx, params);
  const hasFilter = Object.keys(addressFilter).length > 0;
  const where: Record<string, unknown> = {
    isActive: true,
    ...(hasFilter ? { creator: { profile: { address: addressFilter } } } : {}),
    // Only events whose audience includes the caller (BUG-115).
    AND: [audienceWhere('creator', userId, ctx)],
    // `upcoming`: today onwards (My Events → Events near you), instead of oldest-first history.
    ...(params.upcoming ? { date: { gte: todayInIndia() } } : {}),
  };
  if (params.q) where.title = { contains: params.q, mode: 'insensitive' };

  // Events still to come or under way first, the soonest start first; finished ones after,
  // the most recent first (BUG-123: past events used to fill the top, and the app reads only
  // the first page). "Finished" is the start plus its duration in India time, which the
  // database can't sort on, so the matching events are ordered here and one page is loaded.
  // Fine at a city's scale; a stored end time would let the database do it.
  const timings = await prisma.event.findMany({
    where,
    select: { id: true, date: true, startTime: true, durationMinutes: true },
  });
  const now = Date.now();
  const ordered = timings
    .map((e) => ({
      id: e.id,
      startsAt: eventStartsAt(e.date, e.startTime).getTime(),
      ended: eventEndsAt(e.date, e.startTime, e.durationMinutes).getTime() <= now,
    }))
    .sort((a, b) => {
      if (a.ended !== b.ended) return a.ended ? 1 : -1;
      return (a.ended ? b.startsAt - a.startsAt : a.startsAt - b.startsAt) || a.id - b.id;
    });
  const { skip, take } = toPrismaPagination(params);
  const pageIds = ordered.slice(skip, skip + take).map((e) => e.id);
  const rows = await prisma.event.findMany({
    where: { id: { in: pageIds } },
    include: {
      creator: { select: { id: true, profile: { select: { name: true, photoUrl: true } } } },
      _count: { select: { attendees: true } },
    },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const items = pageIds.flatMap((id) => byId.get(id) ?? []);
  const total = ordered.length;
  const [ratings, withState] = await Promise.all([
    eventRatingMap(items),
    withViewerEventState(items, userId),
  ]);
  const enriched = withState.map((e) => ({
    ...e,
    ratingAvg: ratings.get(e.id)?.avg ?? null,
    ratingCount: ratings.get(e.id)?.count ?? 0,
  }));
  return { items: enriched, meta: buildMeta(params.page, params.pageSize, total) };
}

/**
 * Who may review an event: someone who joined it, once it has started — never its host.
 * Returns null when allowed, else the reason (what the API reports).
 */
function eventReviewBlocker(
  event: { creatorId: number; date: Date; startTime: Date | null },
  userId: number,
  attendance: { status: string } | null,
): string | null {
  if (event.creatorId === userId) return "You can't review your own event";
  if (attendance?.status !== 'joined') return 'Only people who joined this event can review it';
  if (!hasEventStarted(event)) return 'You can review this event after it starts';
  return null;
}

export async function getEvent(id: number, viewerId?: number) {
  const event = await prisma.event.findUnique({
    where: { id },
    include: {
      creator: {
        select: {
          id: true,
          profile: {
            select: {
              id: true,
              name: true,
              photoUrl: true,
              aboutMe: true,
              serviceTypes: { where: { subcategory: { isActive: true } }, include: { subcategory: true }, take: 1 },
              address: { include: { area: { include: { city: true } } } },
            },
          },
        },
      },
      rawMaterials: true,
      _count: { select: { attendees: { where: { status: 'joined' } } } },
    },
  });
  if (!event) throw ApiError.notFound('This event is no longer available');

  // Reviews, the rating and the dates come from the whole series, the main event and its child
  // events (BUG-121), so a new date shows the reviews of the earlier ones.
  const seriesId = eventSeriesId(event);
  const isHost = viewerId != null && event.creatorId === viewerId;
  const [agg, ratings, seriesRows, myReview, signUps] = await Promise.all([
    prisma.eventRating.aggregate({
      where: { parentEventId: seriesId, rating: { not: null } },
      _avg: { rating: true },
      _count: { rating: true },
    }),
    prisma.eventRating.findMany({
      where: { parentEventId: seriesId },
      orderBy: { createdAt: 'desc' },
      take: 10,
      include: {
        user: { select: { id: true, userType: true, profile: { select: { name: true } } } },
        // The date the reviewer attended.
        event: { select: { id: true, date: true, startTime: true } },
      },
    }),
    prisma.event.findMany({
      where: { isActive: true, OR: [{ id: seriesId }, { parentEventId: seriesId }] },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
      select: { id: true, date: true, startTime: true, durationMinutes: true },
    }),
    viewerId
      ? prisma.eventRating.findFirst({
          where: { parentEventId: seriesId, userId: viewerId },
          orderBy: { id: 'desc' },
          select: { eventId: true, rating: true, review: true },
        })
      : null,
    isHost ? prisma.eventAttendee.count({ where: { eventId: id, status: { in: SIGNED_UP } } }) : 0,
  ]);

  let myAttendance: { status: string; paymentStatus: string | null } | null = null;
  if (viewerId) {
    const a = await prisma.eventAttendee.findFirst({ where: { eventId: id, userId: viewerId } });
    if (a) myAttendance = { status: a.status, paymentStatus: a.paymentStatus };
  }

  // The host's own address goes to the host only; everyone else gets the neighbourhood and
  // city. It used to send the host's full home address to every viewer.
  const creatorProfile = event.creator.profile;
  const creator = creatorProfile
    ? {
        ...event.creator,
        profile: { ...creatorProfile, address: isHost ? creatorProfile.address : areaAndCityOnly(creatorProfile.address) },
      }
    : event.creator;
  return {
    ...event,
    creator,
    ratings,
    ratingAvg: agg._avg.rating != null ? Math.round(agg._avg.rating * 10) / 10 : null,
    ratingCount: agg._count.rating,
    myAttendance,
    myReview,
    // Decided here so the app never needs its own copy of the review rules.
    isHost,
    hasStarted: hasEventStarted(event),
    hasEnded: hasEventEnded(event),
    // When it starts and ends, so an open page can refresh itself then (BUG-125).
    startsAt: eventStartsAt(event.date, event.startTime),
    endsAt: eventEndsAt(event.date, event.startTime, event.durationMinutes),
    canReview: viewerId != null && eventReviewBlocker(event, viewerId, myAttendance) === null,
    // Open to join until it ends, also while it runs (BUG-126); withdrawing stops at the start.
    canJoin: !isHost && !hasEventEnded(event) && myAttendance?.status !== 'joined',
    isChild: event.parentEventId != null,
    mainEventId: seriesId,
    canCreateChild: isHost && event.isActive,
    seriesEvents: seriesRows.map((e) => ({ ...e, hasStarted: hasEventStarted(e), hasEnded: hasEventEnded(e) })),
    // The form fields the host can't change, and why (the app greys them out).
    lockedFields: isHost ? lockedEventFields(event.parentEventId != null, signUps > 0) : {},
  };
}

// ── Events lifecycle (create / join / withdraw / pay / rate) ──

/** Most an event can be scheduled ahead — the app's date picker offers the next 365 days. */
const MAX_EVENT_LEAD_MS = 366 * 24 * 60 * 60 * 1000;

/** A new (or rescheduled) event must start in the future, and within the next year. */
function assertSchedulable(date: Date, startTime: Date | null) {
  const startsAt = eventStartsAt(date, startTime);
  if (startsAt <= new Date()) {
    throw ApiError.badRequest('Start time must be in the future', fieldError('startTime', 'Start time must be in the future'));
  }
  if (startsAt.getTime() - Date.now() > MAX_EVENT_LEAD_MS) {
    throw ApiError.badRequest('Pick a date within the next year', fieldError('date', 'Pick a date within the next year'));
  }
}

// ── Event series: child events, edit locks, change alerts (BUG-121) ──

/** Attendees who count as signed up: joined, or waiting for the host's approval. */
const SIGNED_UP = ['joined', 'pending_approval'];

/** The event form's fields, as the app sends them. */
const EVENT_FORM_FIELDS = [
  'title', 'description', 'photoUrl', 'date', 'startTime', 'durationMinutes', 'mode', 'location',
  'onlineLink', 'audience', 'isPaid', 'price', 'maxAttendees', 'rawMaterials',
] as const;

/** What a child event can change; the rest stays as copied from its main event. */
const CHILD_EDITABLE: ReadonlySet<string> = new Set(['audience', 'date', 'startTime', 'isPaid', 'price']);

/** What the host can't change once anyone has signed up (an admin still can move the date). */
const LOCKED_ONCE_JOINED: ReadonlySet<string> = new Set([
  'date', 'startTime', 'mode', 'location', 'onlineLink', 'isPaid', 'price',
]);

const CHILD_LOCKED_MSG = 'This is a child event: only who can see it, the date, the time and the price can be changed';

function lockedOnceJoinedMessage(field: string) {
  if (field === 'date' || field === 'startTime') {
    return (
      "People have joined, so the date and time can't be changed. " +
      'Create a child event for a new date, or contact support.'
    );
  }
  const what =
    field === 'isPaid' || field === 'price' ? 'the price' : field === 'onlineLink' ? 'the link' : 'the place';
  return `People have joined, so ${what} can't be changed. Contact support if it has to change.`;
}

/** The form fields the host can't change, and why: copied from the main event, or people joined. */
function lockedEventFields(isChild: boolean, hasSignUps: boolean) {
  const locked: Record<string, 'main_event' | 'joined'> = {};
  for (const f of EVENT_FORM_FIELDS) {
    if (isChild && !CHILD_EDITABLE.has(f)) locked[f] = 'main_event';
    else if (hasSignUps && LOCKED_ONCE_JOINED.has(f)) locked[f] = 'joined';
  }
  return locked;
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const hhmm = (t: Date | null) => (t ? t.toISOString().slice(11, 16) : '');
const asText = (v: unknown) => (v == null ? '' : String(v).trim());
const asNumber = (v: unknown) => (v == null || v === '' ? null : Number(v));

/** The fields an edit really changes: the app sends the whole form, changed or not. */
function changedEventFields(event: Event, data: Partial<CreateEventInput>): string[] {
  const changed: string[] = [];
  const differs = (key: string, a: unknown, b: unknown) => {
    if (a !== b) changed.push(key);
  };
  if (data.date !== undefined) differs('date', ymd(parseDate(data.date) ?? event.date), ymd(event.date));
  if (data.startTime !== undefined) differs('startTime', hhmm(parseDate(data.startTime)), hhmm(event.startTime));
  const texts = ['title', 'description', 'photoUrl', 'mode', 'onlineLink', 'audience', 'eligibilityGender'] as const;
  for (const key of texts) {
    if (data[key] !== undefined) differs(key, asText(data[key]), asText(event[key]));
  }
  // A place is its text and, when picked from place search, its place id.
  if (
    (data.location !== undefined && asText(data.location) !== asText(event.location)) ||
    (data.googlePlaceId !== undefined && (data.googlePlaceId ?? null) !== event.googlePlaceId)
  ) {
    changed.push('location');
  }
  for (const key of ['durationMinutes', 'maxAttendees', 'eligibilityMinAge', 'price'] as const) {
    if (data[key] !== undefined) differs(key, asNumber(data[key]), asNumber(event[key]));
  }
  for (const key of ['isPaid', 'isPrivate'] as const) {
    if (data[key] !== undefined) differs(key, data[key], event[key]);
  }
  return changed;
}

/** How an attendee's notification names a changed field (visibility changes aren't sent). */
const CHANGE_LABELS: Record<string, string> = {
  title: 'title',
  description: 'description',
  photoUrl: 'photo',
  date: 'date and time',
  startTime: 'date and time',
  durationMinutes: 'duration',
  mode: 'place',
  location: 'place',
  onlineLink: 'link',
  isPaid: 'price',
  price: 'price',
  maxAttendees: 'number of places',
  eligibilityMinAge: 'eligibility',
  eligibilityGender: 'eligibility',
};

const listOf = (items: string[]) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

/** Tells everyone who joined or is waiting for approval (and [also]) that their event changed. */
async function notifyEventChange(eventId: number, title: string, body: string, also: number[] = []) {
  const attendees = await prisma.eventAttendee.findMany({
    where: { eventId, status: { in: SIGNED_UP } },
    select: { userId: true },
  });
  const userIds = [...attendees.map((a) => a.userId), ...also];
  await emitToMany(userIds, { title, body, type: 'event_update', entityType: 'event', entityId: eventId });
}

/** Two events of one series can't start at the same moment. [msg] is the host's wording. */
async function assertFreeInSeries(
  seriesId: number,
  date: Date,
  startTime: Date | null,
  exceptId?: number,
  msg = 'You already host this event at that date and time',
) {
  const startsAt = eventStartsAt(date, startTime).getTime();
  const series = await prisma.event.findMany({
    where: {
      isActive: true,
      OR: [{ id: seriesId }, { parentEventId: seriesId }],
      ...(exceptId != null ? { id: { not: exceptId } } : {}),
    },
    select: { date: true, startTime: true },
  });
  if (series.some((e) => eventStartsAt(e.date, e.startTime).getTime() === startsAt)) {
    throw ApiError.badRequest(msg, fieldError('startTime', msg));
  }
}

export async function createEvent(userId: number, data: CreateEventInput) {
  await assertAudienceFits(userId, data.audience);
  const date = parseDate(data.date) ?? new Date();
  const startTime = parseDate(data.startTime);
  assertSchedulable(date, startTime);
  const event = await prisma.event.create({
    data: {
      creatorId: userId,
      title: data.title,
      description: data.description,
      photoUrl: data.photoUrl,
      date,
      startTime,
      durationMinutes: data.durationMinutes,
      mode: data.mode,
      location: data.location,
      latitude: data.latitude,
      longitude: data.longitude,
      googlePlaceId: data.googlePlaceId,
      onlineLink: data.onlineLink,
      audience: data.audience,
      isPrivate: data.isPrivate ?? false,
      isPaid: data.isPaid ?? false,
      price: data.price,
      maxAttendees: data.maxAttendees,
      eligibilityMinAge: data.eligibilityMinAge,
      eligibilityGender: data.eligibilityGender,
      allowCloning: data.allowCloning ?? false,
      adminApprovalNeeded: data.adminApprovalNeeded ?? false,
      rawMaterials: data.rawMaterials?.length
        ? { create: data.rawMaterials.map((material) => ({ material })) }
        : undefined,
    },
    include: eventCardInclude,
  });
  await bumpUserStats(userId, { eventsHosted: 1 });
  return event;
}

export interface CloneEventInput {
  date: string;
  startTime: string;
  audience?: Audience;
  isPaid?: boolean;
  price?: number;
}

/**
 * "Create a child event": the host runs their event again on another date (BUG-121). Only who
 * can see it, the date and time, and free/paid can differ; everything else is copied here from
 * the main event, so an altered request can't change it. A child's child joins the main
 * event's series. Every event can be cloned by its host for now (the guidelines leave the
 * "Allow cloning" switch out of the MVP), so `allowCloning` isn't checked.
 */
export async function cloneEvent(eventId: number, userId: number, data: CloneEventInput) {
  const source = await prisma.event.findUnique({
    where: { id: eventId },
    select: { id: true, parentEventId: true, creatorId: true, isActive: true },
  });
  if (!source?.isActive) throw ApiError.notFound('This event is no longer available');
  const main = await prisma.event.findUnique({ where: { id: eventSeriesId(source) }, include: { rawMaterials: true } });
  if (source.creatorId !== userId || main?.creatorId !== userId) {
    throw ApiError.forbidden('Only the host can create a child event');
  }

  const audience = data.audience ?? (main.audience as Audience);
  await assertAudienceFits(userId, audience);
  const date = parseDate(data.date) ?? new Date();
  const startTime = parseDate(data.startTime);
  assertSchedulable(date, startTime);
  await assertFreeInSeries(main.id, date, startTime);
  const isPaid = data.isPaid ?? main.isPaid;
  const price = isPaid ? (data.price ?? main.price) : null;
  if (isPaid && price == null) {
    throw ApiError.badRequest('Enter a price for a paid event', fieldError('price', 'Enter a price for a paid event'));
  }

  const child = await prisma.event.create({
    data: {
      creatorId: userId,
      parentEventId: main.id,
      clonedBy: userId,
      title: main.title,
      description: main.description,
      photoUrl: main.photoUrl,
      date,
      startTime,
      durationMinutes: main.durationMinutes,
      mode: main.mode,
      location: main.location,
      latitude: main.latitude,
      longitude: main.longitude,
      googlePlaceId: main.googlePlaceId,
      onlineLink: main.onlineLink,
      visibilityCircleId: main.visibilityCircleId,
      audience,
      isPrivate: main.isPrivate,
      isPaid,
      price,
      maxAttendees: main.maxAttendees,
      couponId: main.couponId,
      eligibilityMinAge: main.eligibilityMinAge,
      eligibilityGender: main.eligibilityGender,
      adminApprovalNeeded: main.adminApprovalNeeded,
      allowCloning: main.allowCloning,
      rawMaterials: main.rawMaterials.length
        ? { create: main.rawMaterials.map(({ material }) => ({ material })) }
        : undefined,
    },
    include: eventCardInclude,
  });
  await bumpUserStats(userId, { eventsHosted: 1 });
  return child;
}

export async function updateEvent(eventId: number, userId: number, data: Partial<CreateEventInput>) {
  const event = await prisma.event.findUnique({ where: { id: eventId } });
  if (!event) throw ApiError.notFound('This event is no longer available');
  if (event.creatorId !== userId) throw ApiError.forbidden('Only the host can edit this event');
  await assertAudienceFits(userId, data.audience);

  // A child event keeps its main event's details; once anyone has signed up, the date, place
  // and price stay put (an admin can still move the date) (BUG-121).
  const changed = changedEventFields(event, data);
  const childLocked = event.parentEventId != null ? changed.find((f) => !CHILD_EDITABLE.has(f)) : undefined;
  if (childLocked) throw ApiError.badRequest(CHILD_LOCKED_MSG, fieldError(childLocked, CHILD_LOCKED_MSG));
  const joinLocked = changed.find((f) => LOCKED_ONCE_JOINED.has(f));
  if (joinLocked && (await prisma.eventAttendee.count({ where: { eventId, status: { in: SIGNED_UP } } })) > 0) {
    const msg = lockedOnceJoinedMessage(joinLocked);
    throw ApiError.badRequest(msg, fieldError(joinLocked, msg));
  }

  // Only a reschedule has to be in the future — editing the description of an event that has
  // already started must still work.
  const nextDate = data.date ? parseDate(data.date) ?? event.date : event.date;
  const nextStart = data.startTime !== undefined ? parseDate(data.startTime) : event.startTime;
  if (eventStartsAt(nextDate, nextStart).getTime() !== eventStartsAt(event.date, event.startTime).getTime()) {
    assertSchedulable(nextDate, nextStart);
    await assertFreeInSeries(eventSeriesId(event), nextDate, nextStart, eventId);
  }
  if (data.maxAttendees != null) {
    const joined = await prisma.eventAttendee.count({ where: { eventId, status: 'joined' } });
    if (data.maxAttendees < joined) {
      const msg = `Max attendees can't be less than the ${joined} people already joined`;
      throw ApiError.badRequest(msg, fieldError('maxAttendees', msg));
    }
  }

  const updated = await prisma.event.update({
    where: { id: eventId },
    data: {
      title: data.title,
      description: data.description,
      photoUrl: data.photoUrl,
      date: data.date ? parseDate(data.date) ?? undefined : undefined,
      startTime: data.startTime !== undefined ? parseDate(data.startTime) : undefined,
      durationMinutes: data.durationMinutes,
      mode: data.mode,
      location: data.location,
      latitude: data.latitude,
      longitude: data.longitude,
      googlePlaceId: data.googlePlaceId,
      onlineLink: data.onlineLink,
      audience: data.audience,
      isPrivate: data.isPrivate,
      isPaid: data.isPaid,
      price: data.price,
      maxAttendees: data.maxAttendees,
      eligibilityGender: data.eligibilityGender,
      eligibilityMinAge: data.eligibilityMinAge,
    },
    include: eventCardInclude,
  });
  // Child events share their main event's photo: delete the old one only when nothing uses it.
  if (data.photoUrl !== undefined && data.photoUrl !== event.photoUrl && event.photoUrl) {
    const stillUsed = await prisma.event.count({ where: { photoUrl: event.photoUrl, id: { not: eventId } } });
    if (stillUsed === 0) void destroyByUrl(event.photoUrl, 'image');
  }
  const what = [...new Set(changed.map((f) => CHANGE_LABELS[f]).filter(Boolean))];
  if (what.length) {
    await notifyEventChange(eventId, `"${updated.title}" was updated`, `The host changed the ${listOf(what)}.`);
  }
  return updated;
}

/**
 * Admin: moves an event to a new date and time, also after people joined (when the host can't).
 * Everyone signed up, and the host, is told. Returns the old and new values for the audit log,
 * or null when nothing changed.
 */
export async function rescheduleEvent(eventId: number, data: { date: string; startTime: string }) {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { id: true, title: true, creatorId: true, parentEventId: true, date: true, startTime: true },
  });
  if (!event) throw ApiError.notFound('This event is no longer available');
  const date = parseDate(data.date) ?? event.date;
  const startTime = parseDate(data.startTime);
  if (eventStartsAt(date, startTime).getTime() === eventStartsAt(event.date, event.startTime).getTime()) return null;
  assertSchedulable(date, startTime);
  const clash = 'Another date of this event is already at that time';
  await assertFreeInSeries(eventSeriesId(event), date, startTime, event.id, clash);
  const updated = await prisma.event.update({ where: { id: eventId }, data: { date, startTime } });
  await notifyEventChange(
    eventId,
    `"${event.title}" has a new date`,
    `It's now on ${formatEventWhen(updated.date, updated.startTime)}.`,
    [event.creatorId],
  );
  return {
    from: { date: ymd(event.date), startTime: hhmm(event.startTime) },
    to: { date: ymd(updated.date), startTime: hhmm(updated.startTime) },
  };
}

/**
 * Checks a user may enter the event, returning it with their existing attendee row. Shared
 * by joining (free events) and paying (paid events) so both enforce the same rules.
 */
async function eventEntry(eventId: number, userId: number) {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    include: { _count: { select: { attendees: { where: { status: 'joined' } } } } },
  });
  if (!event) throw ApiError.notFound('This event is no longer available');
  if (event.creatorId === userId) throw ApiError.badRequest('You are hosting this event');
  const existing = await prisma.eventAttendee.findFirst({ where: { eventId, userId } });
  if (existing?.status === 'joined' || existing?.status === 'pending_approval') {
    return { event, existing, alreadyIn: true };
  }
  // Open until it ends, also while it runs (BUG-126).
  if (hasEventEnded(event)) throw ApiError.badRequest('This event has ended');
  if (event.maxAttendees && event._count.attendees >= event.maxAttendees) {
    throw ApiError.badRequest('This event is full');
  }
  return { event, existing, alreadyIn: false };
}

/** How a notification names a member. */
async function nameOf(userId: number): Promise<string> {
  const profile = await prisma.profile.findUnique({ where: { userId }, select: { name: true } });
  return profile?.name?.trim() || 'Someone';
}

/** Adds (or re-adds) the attendee — awaiting approval when the host vets attendees. */
async function admitAttendee(
  event: { id: number; title: string; creatorId: number; adminApprovalNeeded: boolean },
  userId: number,
  existing: { id: number } | null,
  paymentStatus: string | null,
) {
  const status = event.adminApprovalNeeded ? 'pending_approval' : 'joined';
  const attendee = existing
    ? await prisma.eventAttendee.update({ where: { id: existing.id }, data: { status, paymentStatus } })
    : await prisma.eventAttendee.create({ data: { eventId: event.id, userId, status, paymentStatus } });
  await emitNotification({
    userId: event.creatorId,
    title: 'New attendee',
    body: `${await nameOf(userId)} joined "${event.title}"`,
    type: 'event_invite',
    entityType: 'event',
    entityId: event.id,
  });
  return attendee;
}

/** Joins a free event. A paid event is joined only by paying (`payForEvent`). */
export async function joinEvent(eventId: number, userId: number) {
  const { event, existing, alreadyIn } = await eventEntry(eventId, userId);
  if (alreadyIn) return existing!;
  // Someone who paid and later withdrew rejoins without paying again.
  if (event.isPaid && existing?.paymentStatus !== 'paid') {
    throw new ApiError(402, 'Payment required to join this event', { amount: Number(event.price ?? 0) });
  }
  return admitAttendee(event, userId, existing, event.isPaid ? 'paid' : null);
}

export async function withdrawEvent(eventId: number, userId: number) {
  const existing = await prisma.eventAttendee.findFirst({ where: { eventId, userId } });
  if (!existing) throw ApiError.badRequest('You have not joined this event');
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { date: true, startTime: true } });
  if (event && hasEventStarted(event)) throw ApiError.badRequest("You can't withdraw once the event has started");
  return prisma.eventAttendee.update({ where: { id: existing.id }, data: { status: 'withdrawn' } });
}

/** A payment that cleared, from the gateway (or the mock). */
export interface ClearedPayment {
  amount: number;
  couponId?: number | null;
  discount?: number;
  transactionRef: string;
  paidAt: Date;
}

/** What joining this paid event costs the user now (with their coupon), checking they can join. */
export async function eventPaymentQuote(eventId: number, userId: number, couponCode?: string) {
  const { event, existing, alreadyIn } = await eventEntry(eventId, userId);
  if (!event.isPaid) throw ApiError.badRequest('This event is free');
  if (existing?.paymentStatus === 'paid') {
    throw ApiError.conflict(alreadyIn ? 'You have already paid for this event' : 'Already paid — join again for free');
  }
  const base = Number(event.price ?? 0);
  const coupon = await resolveCoupon(couponCode, base);
  const discount = coupon?.discount ?? 0;
  return { amount: Math.max(base - discount, 0), couponId: coupon?.couponId ?? null, discount, title: event.title, mode: event.mode };
}

/** Records a cleared payment and admits the user, checking again that they still can (not full, not ended). */
export async function recordEventPayment(eventId: number, userId: number, cleared: ClearedPayment) {
  const { event, existing, alreadyIn } = await eventEntry(eventId, userId);
  if (!event.isPaid) throw ApiError.badRequest('This event is free');
  if (existing?.paymentStatus === 'paid') throw ApiError.conflict('You have already paid for this event');
  const payment = await prisma.eventPayment.create({
    data: {
      eventId,
      userId,
      amount: cleared.amount,
      couponId: cleared.couponId ?? undefined,
      discountApplied: cleared.discount ?? 0,
      paymentStatus: 'paid',
      transactionRef: cleared.transactionRef,
      paidAt: cleared.paidAt,
    },
  });
  if (cleared.couponId) await redeemCoupon(cleared.couponId, userId, 'event', payment.id);

  if (alreadyIn) {
    // Joined before payment was enforced: keep their place, now paid.
    await prisma.eventAttendee.update({ where: { id: existing!.id }, data: { paymentStatus: 'paid' } });
  } else {
    await admitAttendee(event, userId, existing, 'paid');
  }
  return payment;
}

/** The mock gateway's one-step payment (PAYMENTS_MODE=mock; the current app's "Pay"). */
export async function payForEvent(eventId: number, userId: number, couponCode?: string) {
  const quote = await eventPaymentQuote(eventId, userId, couponCode);
  const charge = mockCharge(quote.amount); // MOCK gateway
  return recordEventPayment(eventId, userId, { ...quote, transactionRef: charge.transactionRef, paidAt: charge.paidAt });
}

export async function rateEvent(
  eventId: number,
  userId: number,
  data: { rating: number; review?: string },
) {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { id: true, parentEventId: true, creatorId: true, date: true, startTime: true },
  });
  if (!event) throw ApiError.notFound('This event is no longer available');
  const attendance = await prisma.eventAttendee.findFirst({ where: { eventId, userId }, select: { status: true } });
  const blocker = eventReviewBlocker(event, userId, attendance);
  if (blocker) throw event.creatorId === userId ? ApiError.forbidden(blocker) : ApiError.badRequest(blocker);

  // One review per person per series (BUG-121): reviewing another date of it updates that
  // review, now tagged with this date, so regulars don't outweigh everyone else. Reviews of one
  // series take turns, so a double tap can't add a second one.
  const seriesId = eventSeriesId(event);
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM events WHERE id = ${seriesId} FOR UPDATE`;
    const existing = await tx.eventRating.findFirst({
      where: { parentEventId: seriesId, userId },
      orderBy: { id: 'desc' },
    });
    if (existing) {
      return tx.eventRating.update({
        where: { id: existing.id },
        data: { eventId, rating: data.rating, review: data.review ?? null },
      });
    }
    return tx.eventRating.create({
      data: { eventId, parentEventId: seriesId, userId, rating: data.rating, review: data.review ?? null },
    });
  });
}

export async function requestEventDeletion(eventId: number, userId: number, reason?: string) {
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { creatorId: true } });
  if (!event) throw ApiError.notFound('This event is no longer available');
  if (event.creatorId !== userId) throw ApiError.forbidden('Only the host can request deletion');
  return prisma.eventDeletionRequest.create({
    data: { eventId, requestedBy: userId, reason, status: 'pending' },
  });
}

export async function myEvents(userId: number) {
  const [hosted, attending] = await Promise.all([
    prisma.event.findMany({
      where: { creatorId: userId, isActive: true },
      orderBy: { date: 'desc' },
      include: eventCardInclude,
    }),
    prisma.event.findMany({
      where: { isActive: true, attendees: { some: { userId, status: 'joined' } } },
      orderBy: { date: 'desc' },
      include: eventCardInclude,
    }),
  ]);
  const ratings = await eventRatingMap([...hosted, ...attending]);
  const enrich = async (items: typeof hosted) =>
    (await withViewerEventState(items, userId)).map((e) => ({
      ...e,
      ratingAvg: ratings.get(e.id)?.avg ?? null,
      ratingCount: ratings.get(e.id)?.count ?? 0,
    }));
  const [hostedOut, attendingOut] = await Promise.all([enrich(hosted), enrich(attending)]);
  return { hosted: hostedOut, attending: attendingOut };
}

// ── Interest Groups ──────────────────────────────────────────
export async function listGroups(
  userId: number,
  params: PaginationParams & { q?: string; scope?: HomeScope; areaId?: number; areaIds?: number[]; excludeMine?: boolean },
) {
  const ctx = await resolveUserScopeContext(userId);
  const addressFilter = await listAddressFilter(params.scope ?? 'city', ctx, params);
  const hasFilter = Object.keys(addressFilter).length > 0;
  const where: Record<string, unknown> = {
    isActive: true,
    ...(hasFilter ? { creator: { profile: { address: addressFilter } } } : {}),
    // Only groups whose "Members from" includes the caller (BUG-115).
    AND: [audienceWhere('creator', userId, ctx)],
  };
  if (params.q) where.title = { contains: params.q, mode: 'insensitive' };
  // Groups to discover only: not the caller's own, nor ones they're in or waiting to join.
  if (params.excludeMine) {
    where.creatorId = { not: userId };
    where.members = { none: { userId, status: { in: ['joined', 'pending_approval'] } } };
  }

  const [items, total] = await Promise.all([
    prisma.interestGroup.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      // Same card shape as My Groups: the member count is people who have joined (not those
      // who left or are still waiting).
      include: groupCardInclude,
      ...toPrismaPagination(params),
    }),
    prisma.interestGroup.count({ where }),
  ]);
  return { items, meta: buildMeta(params.page, params.pageSize, total) };
}

const groupCardInclude = {
  creator: { select: { id: true, profile: { select: { name: true, photoUrl: true } } } },
  _count: { select: { members: { where: { status: 'joined' } } } },
};

export interface CreateGroupInput {
  audience?: Audience;
  title: string;
  description?: string;
  photoUrl?: string;
  durationDays?: number;
  isPrivate?: boolean;
  isPaid?: boolean;
  price?: number;
  maxMembers?: number;
  eligibilityMinAge?: number;
  eligibilityGender?: 'all' | 'male' | 'female';
  adminApprovalNeeded?: boolean;
  multipleAdminsAllowed?: boolean;
}

export async function getGroup(id: number, viewerId?: number) {
  const group = await prisma.interestGroup.findUnique({
    where: { id },
    include: {
      creator: {
        select: {
          id: true,
          profile: {
            select: {
              name: true,
              photoUrl: true,
              address: { select: { area: { select: { areaName: true } } } },
            },
          },
        },
      },
      posts: {
        orderBy: { id: 'desc' },
        take: 10,
        include: {
          post: {
            include: {
              user: { select: { id: true, profile: { select: { name: true, photoUrl: true } } } },
              media: { take: 1, orderBy: { sortOrder: 'asc' } },
              _count: { select: { likes: true, comments: true } },
            },
          },
        },
      },
      _count: { select: { members: { where: { status: 'joined' } } } },
    },
  });
  // A group its admin closed (BUG-081) is gone, even from an old link or notification.
  if (!group || !group.isActive) throw ApiError.notFound('This group is no longer available');

  const agg = await prisma.interestGroupRating.aggregate({
    where: { groupId: id },
    _avg: { rating: true },
    _count: { rating: true },
  });

  let myMembership: { status: string; paymentStatus: string | null; muted: boolean } | null = null;
  let isCreator = false;
  let clearedAt: Date | null = null;
  if (viewerId) {
    isCreator = group.creatorId === viewerId;
    const m = await prisma.interestGroupMember.findFirst({ where: { groupId: id, userId: viewerId } });
    if (m) {
      myMembership = { status: m.status, paymentStatus: m.paymentStatus, muted: m.muted };
      clearedAt = m.chatClearedAt;
    }
  }

  let requestCount = 0;
  if (viewerId && (isCreator || (await prisma.interestGroupAdmin.count({ where: { groupId: id, userId: viewerId } })) > 0)) {
    requestCount = await prisma.interestGroupMember.count({ where: { groupId: id, status: 'pending_approval' } });
  }

  const { posts, ...rest } = group;
  // Whoever created the group anchors it to a place; that is what the discussions header names.
  const area = group.creator.profile?.address?.area?.areaName ?? null;
  const visible = posts
    .map((gp) => gp.post)
    // "Clear chat" hides history for the member who asked, not for the group.
    .filter((post) => clearedAt === null || post.createdAt > clearedAt);
  const discussions = viewerId ? await decorateDiscussions(visible, viewerId) : visible;

  return {
    ...rest,
    area,
    discussions,
    ratingAvg: agg._avg.rating != null ? Math.round(agg._avg.rating * 10) / 10 : null,
    ratingCount: agg._count.rating,
    myMembership,
    isCreator,
    // How many people wait for an answer, for the group's admins only.
    requestCount,
  };
}

/** The group's discussions, optionally narrowed to posts by members living in one area —
 *  the same per-section area scoping Home applies to its own Community Discussions. Kept
 *  separate from `getGroup` so changing the area refetches a list, not the whole profile. */
export async function listGroupDiscussions(groupId: number, viewerId: number, areaId?: number) {
  const member = await prisma.interestGroupMember.findFirst({
    where: { groupId, userId: viewerId },
    select: { chatClearedAt: true },
  });
  const clearedAt = member?.chatClearedAt ?? null;

  const ctx = await resolveUserScopeContext(viewerId);
  const safeAreaId = await sanitizeAreaOverride(areaId, ctx.cityId);

  const rows = await prisma.interestGroupPost.findMany({
    where: {
      groupId,
      ...(safeAreaId ? { post: { user: { profile: { address: { areaId: safeAreaId } } } } } : {}),
    },
    orderBy: { id: 'desc' },
    take: 10,
    include: {
      post: {
        include: {
          user: { select: { id: true, profile: { select: { name: true, photoUrl: true } } } },
          media: { take: 1, orderBy: { sortOrder: 'asc' } },
          _count: { select: { likes: true, comments: true } },
        },
      },
    },
  });

  return decorateDiscussions(
    rows.map((gp) => gp.post).filter((post) => clearedAt === null || post.createdAt > clearedAt),
    viewerId,
  );
}

/**
 * Joined members of a group, for the Members action on the group profile. Like the Members
 * list (BUG-104), it leaves out anyone whose Profile visibility excludes the viewer and anyone
 * in a full block with them (either direction); the viewer always sees their own row.
 * The group's admins see everyone: they run the group, and the admin's exit picks the next
 * admin from this list (BUG-081), which must not come up empty.
 * `hiddenCount` is how many joined members were left out, so the count stays honest.
 */
export async function listGroupMembers(groupId: number, viewerId: number) {
  const joined = { groupId, status: 'joined' };
  const [group, adminRows] = await Promise.all([
    prisma.interestGroup.findUnique({
      where: { id: groupId },
      select: { creatorId: true },
    }),
    prisma.interestGroupAdmin.findMany({ where: { groupId }, select: { userId: true } }),
  ]);
  const adminIds = new Set(adminRows.map((a) => a.userId));
  if (group) adminIds.add(group.creatorId);
  const seesEveryone = adminIds.has(viewerId);
  const ctx = seesEveryone ? null : await resolveUserScopeContext(viewerId);
  const [rows, total] = await Promise.all([
    prisma.interestGroupMember.findMany({
      where: ctx
        ? {
            ...joined,
            OR: [
              { userId: viewerId },
              {
                user: {
                  profile: { is: visibleProfileWhere(ctx) },
                  blocksInitiated: { none: { blockedId: viewerId, blockScope: 'full' } },
                  blocksReceived: { none: { blockerId: viewerId, blockScope: 'full' } },
                },
              },
            ],
          }
        : joined,
      orderBy: { joinedAt: 'asc' },
      include: {
        user: { select: { id: true, userType: true, profile: { select: { id: true, name: true, photoUrl: true } } } },
      },
    }),
    prisma.interestGroupMember.count({ where: joined }),
  ]);
  // profileId + isServiceProvider let a name open the right profile screen.
  const members = rows.map((m) => ({
    userId: m.user.id,
    profileId: m.user.profile?.id ?? null,
    isServiceProvider: m.user.userType === 'service_provider',
    name: m.user.profile?.name ?? 'Member',
    photoUrl: m.user.profile?.photoUrl ?? null,
    isCreator: m.user.id === group?.creatorId,
    // The Group Members page lists admins (creator included) apart from members (BUG-082).
    isAdmin: adminIds.has(m.user.id),
    joinedAt: m.joinedAt,
  }));
  return { members, hiddenCount: Math.max(0, total - members.length) };
}

/** Per-member notification mute for one group. */
export async function setGroupMuted(groupId: number, userId: number, muted: boolean) {
  const member = await prisma.interestGroupMember.findFirst({ where: { groupId, userId } });
  if (!member) throw ApiError.forbidden('Join the group first');
  await prisma.interestGroupMember.update({ where: { id: member.id }, data: { muted } });
  return { muted };
}

/** Hides the group's existing discussions from this member only. */
export async function clearGroupChat(groupId: number, userId: number) {
  const member = await prisma.interestGroupMember.findFirst({ where: { groupId, userId } });
  if (!member) throw ApiError.forbidden('Join the group first');
  await prisma.interestGroupMember.update({
    where: { id: member.id },
    data: { chatClearedAt: new Date() },
  });
  return { cleared: true };
}

// ── Groups lifecycle (create / join / leave / pay / rate / post) ──

export async function createGroup(userId: number, data: CreateGroupInput) {
  await assertAudienceFits(userId, data.audience);
  const group = await prisma.interestGroup.create({
    data: {
      creatorId: userId,
      title: data.title,
      description: data.description,
      photoUrl: data.photoUrl,
      durationDays: data.durationDays,
      audience: data.audience,
      isPrivate: data.isPrivate ?? false,
      isPaid: data.isPaid ?? false,
      price: data.price,
      maxMembers: data.maxMembers,
      eligibilityMinAge: data.eligibilityMinAge,
      eligibilityGender: data.eligibilityGender,
      adminApprovalNeeded: data.adminApprovalNeeded ?? false,
      multipleAdminsAllowed: data.multipleAdminsAllowed ?? false,
      admins: { create: { userId, isCreator: true } },
      members: { create: { userId, status: 'joined' } },
    },
    include: groupCardInclude,
  });
  await bumpUserStats(userId, { groupsPartOf: 1 });
  return group;
}

export async function updateGroup(groupId: number, userId: number, data: Partial<CreateGroupInput>) {
  const group = await prisma.interestGroup.findUnique({ where: { id: groupId }, select: { creatorId: true, photoUrl: true } });
  if (!group) throw ApiError.notFound('This group is no longer available');
  if (group.creatorId !== userId) throw ApiError.forbidden('Only the creator can edit this group');
  await assertAudienceFits(userId, data.audience);
  if (data.maxMembers != null) {
    const joined = await prisma.interestGroupMember.count({ where: { groupId, status: 'joined' } });
    if (data.maxMembers < joined) {
      const msg = `Max members can't be less than the current ${joined} members`;
      throw ApiError.badRequest(msg, fieldError('maxMembers', msg));
    }
  }
  const updated = await prisma.interestGroup.update({
    where: { id: groupId },
    data: {
      title: data.title,
      description: data.description,
      photoUrl: data.photoUrl,
      durationDays: data.durationDays,
      audience: data.audience,
      isPrivate: data.isPrivate,
      isPaid: data.isPaid,
      price: data.price,
      maxMembers: data.maxMembers,
      eligibilityGender: data.eligibilityGender,
      eligibilityMinAge: data.eligibilityMinAge,
      adminApprovalNeeded: data.adminApprovalNeeded,
    },
    include: groupCardInclude,
  });
  if (data.photoUrl !== undefined && data.photoUrl !== group.photoUrl && group.photoUrl) {
    void destroyByUrl(group.photoUrl, 'image');
  }
  return updated;
}

/**
 * Checks a user may enter the group, returning it with their existing membership. Shared by
 * joining (free groups) and paying (paid groups) so both enforce the same rules.
 */
async function groupEntry(groupId: number, userId: number) {
  const group = await prisma.interestGroup.findUnique({
    where: { id: groupId },
    include: { _count: { select: { members: { where: { status: 'joined' } } } } },
  });
  if (!group || !group.isActive) throw ApiError.notFound('This group is no longer available');
  if (group.creatorId === userId) throw ApiError.badRequest('You created this group');
  const existing = await prisma.interestGroupMember.findFirst({ where: { groupId, userId } });
  if (existing?.status === 'joined' || existing?.status === 'pending_approval') {
    return { group, existing, alreadyIn: true };
  }
  if (group.maxMembers && group._count.members >= group.maxMembers) {
    throw ApiError.badRequest('This group is full');
  }
  return { group, existing, alreadyIn: false };
}

/** Adds (or re-adds) the member — awaiting approval when the group vets members. */
async function admitMember(
  group: { id: number; title: string; creatorId: number; adminApprovalNeeded: boolean },
  userId: number,
  existing: { id: number } | null,
  paymentStatus: string | null,
) {
  const status = group.adminApprovalNeeded ? 'pending_approval' : 'joined';
  const member = existing
    ? await prisma.interestGroupMember.update({ where: { id: existing.id }, data: { status, paymentStatus } })
    : await prisma.interestGroupMember.create({ data: { groupId: group.id, userId, status, paymentStatus } });

  if (status === 'joined') await bumpUserStats(userId, { groupsPartOf: 1 });
  const creatorMembership = await prisma.interestGroupMember.findFirst({
    where: { groupId: group.id, userId: group.creatorId },
    select: { muted: true },
  });
  if (!creatorMembership?.muted) {
    const name = await nameOf(userId);
    await emitNotification({
      userId: group.creatorId,
      ...(status === 'joined'
        ? { title: 'New member', body: `${name} joined "${group.title}"`, type: 'group_invite' }
        : { title: 'Request to join', body: `${name} wants to join "${group.title}". Approve or decline.`, type: 'group_request' }),
      entityType: 'group',
      entityId: group.id,
    });
  }
  return member;
}

/** Joins a free group. A paid group is joined only by paying (`payForGroup`). */
export async function joinGroup(groupId: number, userId: number) {
  const { group, existing, alreadyIn } = await groupEntry(groupId, userId);
  if (alreadyIn) return existing!;
  // Someone who paid and later exited rejoins without paying again.
  if (group.isPaid && existing?.paymentStatus !== 'paid') {
    throw new ApiError(402, 'Payment required to join this group', { amount: Number(group.price ?? 0) });
  }
  return admitMember(group, userId, existing, group.isPaid ? 'paid' : null);
}

export async function leaveGroup(groupId: number, userId: number, newAdminUserId?: number) {
  const group = await prisma.interestGroup.findUnique({
    where: { id: groupId },
    select: { creatorId: true, title: true, isActive: true },
  });
  if (!group || !group.isActive) throw ApiError.notFound('This group is no longer available');
  if (group.creatorId === userId) return adminExitGroup(groupId, userId, group.title, newAdminUserId);
  const existing = await prisma.interestGroupMember.findFirst({ where: { groupId, userId } });
  if (!existing) throw ApiError.badRequest('You are not a member');
  return prisma.interestGroupMember.update({ where: { id: existing.id }, data: { status: 'exited' } });
}

/**
 * The admin leaves (BUG-081). With other members, they hand the group to one of them first:
 * the new admin owns it from then on, and the handover is recorded. As the only member, they
 * close it instead; it drops out of every list.
 */
async function adminExitGroup(groupId: number, userId: number, title: string, newAdminUserId?: number) {
  const others = await prisma.interestGroupMember.findMany({
    where: { groupId, status: 'joined', userId: { not: userId } },
    select: { userId: true },
  });

  if (others.length === 0) {
    await prisma.$transaction([
      prisma.interestGroup.update({ where: { id: groupId }, data: { isActive: false } }),
      prisma.interestGroupMember.updateMany({ where: { groupId, userId }, data: { status: 'exited' } }),
    ]);
    return { exited: true, closed: true };
  }

  const pick = { newAdminUserId: ['Choose a member to be the new admin'] };
  if (newAdminUserId == null) throw ApiError.badRequest('Choose a new admin before you exit', pick);
  if (!others.some((m) => m.userId === newAdminUserId)) {
    throw ApiError.badRequest('The new admin must be a member of this group', pick);
  }

  await prisma.$transaction([
    prisma.interestGroup.update({ where: { id: groupId }, data: { creatorId: newAdminUserId } }),
    prisma.interestGroupAdmin.deleteMany({ where: { groupId, userId: { in: [userId, newAdminUserId] } } }),
    prisma.interestGroupAdmin.create({ data: { groupId, userId: newAdminUserId, isCreator: true } }),
    prisma.interestGroupOwnershipTransfer.create({
      data: {
        groupId,
        transferredFrom: userId,
        transferredTo: newAdminUserId,
        transferReason: 'creator_exit_request',
        initiatedBy: userId,
      },
    }),
    prisma.interestGroupMember.updateMany({ where: { groupId, userId }, data: { status: 'exited' } }),
  ]);
  await emitNotification({
    userId: newAdminUserId,
    title: 'You are now the group admin',
    body: `You're the admin of "${title}" now.`,
    type: 'group_invite',
    entityType: 'group',
    entityId: groupId,
  });
  return { exited: true, closed: false, newAdminUserId };
}

// ── Requests to join (groups with "Approve Members" on) ──────

/** The group, if [userId] runs it (its creator or one of its admins); 403 otherwise. */
async function requireGroupAdmin(groupId: number, userId: number) {
  const group = await prisma.interestGroup.findUnique({
    where: { id: groupId },
    select: { id: true, title: true, creatorId: true, isActive: true, maxMembers: true, admins: { where: { userId }, select: { id: true } } },
  });
  if (!group || !group.isActive) throw ApiError.notFound('This group is no longer available');
  if (group.creatorId !== userId && group.admins.length === 0) {
    throw ApiError.forbidden('Only the group admin can see requests to join');
  }
  return group;
}

/** Who is waiting to be let in, longest first. */
export async function listGroupRequests(groupId: number, adminId: number) {
  await requireGroupAdmin(groupId, adminId);
  const rows = await prisma.interestGroupMember.findMany({
    where: { groupId, status: 'pending_approval' },
    orderBy: { id: 'asc' },
    include: { user: { select: { id: true, userType: true, isVerified: true, profile: { select: { id: true, name: true, photoUrl: true } } } } },
  });
  return rows.map((r) => ({
    userId: r.user.id,
    profileId: r.user.profile?.id ?? null,
    isServiceProvider: r.user.userType === 'service_provider',
    name: r.user.profile?.name ?? 'Member',
    photoUrl: r.user.profile?.photoUrl ?? null,
    isVerified: r.user.isVerified,
    hasPaid: r.paymentStatus === 'paid',
  }));
}

/** Lets someone in, or turns them down (giving back what they paid), and tells them. */
export async function decideGroupRequest(groupId: number, adminId: number, userId: number, approve: boolean) {
  const group = await requireGroupAdmin(groupId, adminId);
  const request = await prisma.interestGroupMember.findFirst({ where: { groupId, userId, status: 'pending_approval' } });
  if (!request) throw ApiError.conflict('This request was already answered');
  if (approve && group.maxMembers) {
    const joined = await prisma.interestGroupMember.count({ where: { groupId, status: 'joined' } });
    if (joined >= group.maxMembers) throw ApiError.badRequest('This group is full. Raise its member limit to let more people in.');
  }
  // Two admins answering at once: only one answer counts.
  const { count } = await prisma.interestGroupMember.updateMany({
    where: { id: request.id, status: 'pending_approval' },
    data: approve ? { status: 'joined', joinedAt: new Date() } : { status: 'declined' },
  });
  if (count !== 1) throw ApiError.conflict('This request was already answered');
  const paid = request.paymentStatus === 'paid';
  let refunded = false;
  if (approve) {
    await bumpUserStats(userId, { groupsPartOf: 1 });
  } else if (paid) {
    refunded = await refundEntityPayments('group', groupId, `your request to join "${group.title}" was declined`, userId);
    if (refunded) {
      await prisma.$transaction([
        prisma.interestGroupMember.update({ where: { id: request.id }, data: { paymentStatus: 'refunded' } }),
        prisma.interestGroupPayment.updateMany({ where: { groupId, userId, paymentStatus: 'paid' }, data: { paymentStatus: 'refunded' } }),
      ]);
    }
  }
  const money = !paid ? '' : refunded ? ' Your payment is on its way back to you.' : " Your payment hasn't gone back yet. We're looking into it.";
  await emitNotification({
    userId,
    ...(approve
      ? { title: 'Request approved', body: `You're now a member of "${group.title}".` }
      : { title: 'Request declined', body: `Your request to join "${group.title}" was declined.${money}` }),
    type: 'group_invite',
    entityType: 'group',
    entityId: groupId,
  });
  return { userId, status: approve ? 'joined' : 'declined' };
}

/** What joining this paid group costs the user now (with their coupon), checking they can join. */
export async function groupPaymentQuote(groupId: number, userId: number, couponCode?: string) {
  const { group, existing, alreadyIn } = await groupEntry(groupId, userId);
  if (!group.isPaid) throw ApiError.badRequest('This group is free');
  if (existing?.paymentStatus === 'paid') {
    throw ApiError.conflict(alreadyIn ? 'You have already paid for this group' : 'Already paid — join again for free');
  }
  const base = Number(group.price ?? 0);
  const coupon = await resolveCoupon(couponCode, base);
  const discount = coupon?.discount ?? 0;
  return { amount: Math.max(base - discount, 0), couponId: coupon?.couponId ?? null, discount, title: group.title };
}

/** Records a cleared payment and admits the user, checking again that they still can (not full). */
export async function recordGroupPayment(groupId: number, userId: number, cleared: ClearedPayment) {
  const { group, existing, alreadyIn } = await groupEntry(groupId, userId);
  if (!group.isPaid) throw ApiError.badRequest('This group is free');
  if (existing?.paymentStatus === 'paid') throw ApiError.conflict('You have already paid for this group');
  const payment = await prisma.interestGroupPayment.create({
    data: {
      groupId,
      userId,
      amount: cleared.amount,
      couponId: cleared.couponId ?? undefined,
      discountApplied: cleared.discount ?? 0,
      paymentStatus: 'paid',
      transactionRef: cleared.transactionRef,
      paidAt: cleared.paidAt,
    },
  });
  if (cleared.couponId) await redeemCoupon(cleared.couponId, userId, 'group', payment.id);

  if (alreadyIn) {
    // Joined before payment was enforced: keep their place, now paid.
    await prisma.interestGroupMember.update({ where: { id: existing!.id }, data: { paymentStatus: 'paid' } });
  } else {
    await admitMember(group, userId, existing, 'paid');
  }
  return payment;
}

/** The mock gateway's one-step payment (PAYMENTS_MODE=mock; the current app's "Pay"). */
export async function payForGroup(groupId: number, userId: number, couponCode?: string) {
  const quote = await groupPaymentQuote(groupId, userId, couponCode);
  const charge = mockCharge(quote.amount); // MOCK gateway
  return recordGroupPayment(groupId, userId, { ...quote, transactionRef: charge.transactionRef, paidAt: charge.paidAt });
}

export async function rateGroup(
  groupId: number,
  userId: number,
  data: { rating: number; review?: string },
) {
  const group = await prisma.interestGroup.findUnique({ where: { id: groupId }, select: { id: true, creatorId: true } });
  if (!group) throw ApiError.notFound('This group is no longer available');
  if (group.creatorId === userId) throw ApiError.forbidden("You can't review your own group");
  const existing = await prisma.interestGroupRating.findFirst({ where: { groupId, userId } });
  if (existing) {
    return prisma.interestGroupRating.update({
      where: { id: existing.id },
      data: { rating: data.rating, review: data.review ?? null },
    });
  }
  return prisma.interestGroupRating.create({
    data: { groupId, userId, rating: data.rating, review: data.review ?? null },
  });
}

export async function createGroupPost(
  groupId: number,
  userId: number,
  data: { textContent?: string; media?: { mediaType: string; url: string }[] },
) {
  const group = await prisma.interestGroup.findUnique({ where: { id: groupId }, select: { creatorId: true, title: true, isActive: true } });
  if (!group || !group.isActive) throw ApiError.notFound('This group is no longer available');
  const member = await prisma.interestGroupMember.findFirst({
    where: { groupId, userId, status: 'joined' },
  });
  if (!member && group.creatorId !== userId) throw ApiError.forbidden('Only members can post');

  const post = await prisma.post.create({
    data: {
      userId,
      postType: 'share_update',
      textContent: data.textContent,
      media: data.media?.length
        ? { create: data.media.map((m, i) => ({ mediaType: m.mediaType, url: m.url, sortOrder: i })) }
        : undefined,
    },
  });
  await prisma.interestGroupPost.create({ data: { groupId, postId: post.id } });
  await bumpUserStats(userId, { postsMade: 1 });
  void notifyGroupPost(groupId, group.title, userId, post.id, data).catch((err) => logger.error({ err, groupId }, 'group post notifications failed'));
  return post;
}

/** Tells the group's other members about a new post, except those who muted the group and
 *  anyone who has blocked the author or was blocked by them. */
async function notifyGroupPost(
  groupId: number,
  groupTitle: string,
  authorId: number,
  postId: number,
  data: { textContent?: string; media?: { mediaType: string }[] },
) {
  const [members, author] = await Promise.all([
    prisma.interestGroupMember.findMany({
      where: {
        groupId,
        status: 'joined',
        muted: false,
        userId: { not: authorId },
        user: { blocksInitiated: { none: { blockedId: authorId } }, blocksReceived: { none: { blockerId: authorId } } },
      },
      select: { userId: true },
    }),
    nameOf(authorId),
  ]);
  const text = data.textContent?.trim();
  const what = text ? text.slice(0, 80) : data.media?.[0]?.mediaType === 'video' ? 'shared a video' : 'shared a photo';
  await emitToMany(
    members.map((m) => m.userId),
    { title: groupTitle, body: text ? `${author}: ${what}` : `${author} ${what}`, type: 'group_post', entityType: 'post', entityId: postId },
  );
}

export async function myGroups(userId: number) {
  const [owned, joined] = await Promise.all([
    prisma.interestGroup.findMany({
      where: { creatorId: userId, isActive: true },
      orderBy: { createdAt: 'desc' },
      include: groupCardInclude,
    }),
    // Groups the member joined. Their own groups list them as a member too, but those belong
    // under "Your Groups" only.
    prisma.interestGroup.findMany({
      where: { isActive: true, creatorId: { not: userId }, members: { some: { userId, status: 'joined' } } },
      orderBy: { createdAt: 'desc' },
      include: groupCardInclude,
    }),
  ]);
  return { owned, joined };
}

// ── Service Providers ────────────────────────────────────────
/** The providers a viewer may browse in a scope: the list, and the All Services counts. Over
 *  the whole city it follows serviceable pincodes (lib/serviceAreas.ts). */
async function browsableProvidersWhere(
  userId: number,
  params: { scope?: HomeScope; areaId?: number; areaIds?: number[] },
  reach: ProviderReach,
) {
  const ctx = await resolveUserScopeContext(userId);
  const addressFilter = await listAddressFilter(params.scope ?? 'city', ctx, params);
  const where: Record<string, unknown> = {
    // Not the viewer themselves (as on Home), so both screens count the same providers.
    user: { id: { not: userId }, userType: 'service_provider', isActive: true },
    // Only providers whose Profile visibility lets this viewer see them.
    AND: [visibleProfileWhere(ctx)],
    ...providerPlaceWhere(addressFilter, reach),
  };
  return where;
}

export async function listServiceProviders(
  userId: number,
  params: PaginationParams & { q?: string; subcategoryId?: number; scope?: HomeScope; areaId?: number; areaIds?: number[] },
) {
  const reach = await providerReach(userId);
  const where = await browsableProvidersWhere(userId, params, reach);
  if (params.q) where.name = { contains: params.q, mode: 'insensitive' };
  if (params.subcategoryId)
    where.serviceTypes = { some: { subcategoryId: params.subcategoryId } };

  // Providers who serve the viewer's pincode first, then the rest; each newest first.
  const page = toPrismaPagination(params);
  const { items, total } = await servingFirstPage(where, reach.servingViewer, page, (w, skip, take) =>
    prisma.profile.findMany({
      where: w,
      orderBy: { createdAt: 'desc' },
      include: {
        // Every approved service (BUG-099); a pending "Other" stays off the public list.
        serviceTypes: { where: { subcategory: { isActive: true } }, include: { subcategory: true } },
        _count: { select: { ratings: true } },
        ...providerLocationInclude,
      },
      skip,
      take,
    }),
  );
  const serving = new Set(reach.servingViewer);
  const [ratings, viewer] = await Promise.all([spRatingMap(items.map((p) => p.id)), viewerCoords(userId)]);
  const enriched = items.map((p) => ({
    ...withPublicLocation(p, viewer),
    ratingAvg: ratings.get(p.id)?.avg ?? null,
    ratingCount: ratings.get(p.id)?.count ?? p._count.ratings,
    servesYou: serving.has(p.id),
  }));
  return { items: enriched, meta: buildMeta(params.page, params.pageSize, total) };
}

/**
 * Every approved service, by category, with how many providers in scope offer it: the All
 * Services page behind Home's "Explore More" (BUG-087). Counted with the same rule as the list
 * a tile opens (`listServiceProviders` with its subcategoryId), so the two always agree.
 * Services nobody offers yet are included at 0; the catch-all "Other" isn't.
 */
export async function listServiceCatalog(userId: number, params: { scope?: HomeScope; areaId?: number }) {
  const where = await browsableProvidersWhere(userId, params, await providerReach(userId));
  const [categories, counts] = await Promise.all([
    prisma.serviceCategory.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        subcategories: {
          where: { isActive: true, NOT: { name: { in: ['Other', 'Others'] } } },
          orderBy: { name: 'asc' },
          select: { id: true, name: true },
        },
      },
    }),
    prisma.profileServiceType.groupBy({
      by: ['subcategoryId'],
      where: { profile: where },
      _count: { profileId: true },
    }),
  ]);
  const countOf = new Map(counts.map((c) => [c.subcategoryId, c._count.profileId]));
  return categories
    .map((c) => ({
      id: c.id,
      name: c.name,
      services: c.subcategories.map((s) => ({ id: s.id, name: s.name, count: countOf.get(s.id) ?? 0 })),
    }))
    .filter((c) => c.services.length > 0);
}

export async function getServiceProvider(id: number, callerId?: number) {
  const sp = await prisma.profile.findUnique({
    where: { id },
    include: {
      user: { select: { id: true, userType: true, mobile: true, email: true } },
      address: { include: { area: { include: { city: true } } } },
      educations: true,
      professions: { include: { professionMaster: true } },
      serviceTypes: {
        include: {
          subcategory: {
            include: {
              category: true,
              fields: { where: { isActive: true }, select: { fieldType: true } },
            },
          },
        },
      },
      products: {
        where: { isAvailable: true },
        orderBy: { sortOrder: 'asc' },
        include: { customizations: { orderBy: { sortOrder: 'asc' } } },
      },
      rates: { where: { isActive: true }, orderBy: { id: 'asc' } },
      media: { orderBy: { sortOrder: 'asc' } },
      delivery: true,
      availability: true,
      paymentTerms: true,
      ratings: {
        orderBy: { createdAt: 'desc' },
        take: 10,
        include: {
          rater: { select: { id: true, userType: true, profile: { select: { name: true } } } },
        },
      },
    },
  });
  if (!sp) throw ApiError.notFound('This provider is no longer available');
  // Their Profile visibility setting decides who may open this page.
  await assertProfileVisible(
    { userId: sp.userId, profileId: sp.id, address: sp.address ? { areaId: sp.address.areaId, apartment: sp.address.apartment } : null },
    callerId,
  );

  const userId = sp.userId;
  const eventInclude = {
    creator: { select: { id: true, profile: { select: { name: true, photoUrl: true } } } },
    _count: { select: { attendees: true } },
  };
  // A provider's profile shows only the events they created — joining someone else's
  // event must not put it on their page. A resident's (own) profile keeps both.
  const isProvider = sp.user.userType === 'service_provider';
  // Private events appear on a profile only for the host and the people they invited.
  const visibleToCaller =
    callerId === userId
      ? {}
      : {
          OR: [
            { isPrivate: false },
            ...(callerId != null ? [{ invitedUsers: { some: { invitedUserId: callerId } } }] : []),
          ],
        };
  // Narrow "Post in" / "Members from" audiences show only to people in them (BUG-115); the
  // owner sees all of their own.
  const callerPlace = callerId != null && callerId !== userId ? await memberPlace(callerId) : null;
  const forCaller = (owner: 'user' | 'creator') =>
    callerId === userId
      ? {}
      : { AND: [callerId != null && callerPlace ? audienceWhere(owner, callerId, callerPlace) : { audience: 'city' }] };

  const [ragg, hosted, attending, posts, adminGroups, memberGroups, customFields, privacy] = await Promise.all([
    prisma.serviceProviderRating.aggregate({
      where: { profileId: id },
      _avg: { rating: true },
      _count: { rating: true },
    }),
    prisma.event.findMany({
      where: { creatorId: userId, isActive: true, ...visibleToCaller, ...forCaller('creator') },
      orderBy: { date: 'desc' },
      take: 10,
      include: eventInclude,
    }),
    isProvider
      ? Promise.resolve([])
      : prisma.event.findMany({
          where: {
            isActive: true,
            attendees: { some: { userId, status: 'joined' } },
            ...visibleToCaller,
            ...forCaller('creator'),
          },
          orderBy: { date: 'desc' },
          take: 10,
          include: eventInclude,
        }),
    prisma.post.findMany({
      where: { userId, isActive: true, ...forCaller('user') },
      orderBy: { createdAt: 'desc' },
      take: 5,
      include: {
        user: { select: { id: true, profile: { select: { name: true, photoUrl: true } } } },
        media: { take: 1, orderBy: { sortOrder: 'asc' } },
        _count: { select: { likes: true, comments: true } },
      },
    }),
    prisma.interestGroupAdmin.findMany({
      where: { userId, group: forCaller('creator') },
      include: { group: { include: { _count: { select: { members: true } } } } },
    }),
    prisma.interestGroupMember.findMany({
      where: { userId, status: 'joined', group: forCaller('creator') },
      include: { group: { include: { _count: { select: { members: true } } } } },
    }),
    getCustomFieldsForProfile(id, { onlyAnswered: true }),
    prisma.profilePrivacySetting.findUnique({ where: { profileId: id }, select: { showCallButton: true } }),
  ]);

  // Tag + dedupe events (hosting wins over attending) and attach rating averages.
  const hostedIds = new Set(hosted.map((e) => e.id));
  const eventRows = [
    ...hosted.map((e) => ({ ...e, relation: 'hosting' as const })),
    ...attending.filter((e) => !hostedIds.has(e.id)).map((e) => ({ ...e, relation: 'attending' as const })),
  ];
  const [eventRatings, eventRowsWithState] = await Promise.all([
    eventRatingMap(eventRows),
    callerId != null ? withViewerEventState(eventRows, callerId) : eventRows,
  ]);
  const events = eventRowsWithState.map((e) => ({ ...e, ratingAvg: eventRatings.get(e.id)?.avg ?? null }));

  // Tag + dedupe interest groups (admin wins over member).
  const adminGroupIds = new Set(adminGroups.map((a) => a.groupId));
  const groups = [
    ...adminGroups.map((a) => ({ ...a.group, role: 'admin' as const })),
    ...memberGroups
      .filter((m) => !adminGroupIds.has(m.groupId))
      .map((m) => ({ ...m.group, role: 'member' as const })),
  ];

  const { hasMenu, hasDateBooking } = await resolveProviderFeatures(id);
  const showCallButton = privacy?.showCallButton ?? false;
  const isOwner = callerId != null && callerId === sp.userId;
  const mobileVisible = isOwner || showCallButton;

  let isBlocked = false;
  if (callerId != null && !isOwner) {
    const block = await prisma.blockedUser.findUnique({
      where: { blockerId_blockedId: { blockerId: callerId, blockedId: sp.userId } },
    });
    isBlocked = !!block;
  }

  // The published number is the SP's service phone when they've set one, falling back to their
  // sign-in number only if they haven't. Once a service phone exists the credential is never
  // sent to anyone but the owner — publishing a business number must not expose the private
  // one behind it. (An SP is free to make them the same value; that's their choice, not ours.)
  const publishedPhone = sp.servicePhone?.trim() || sp.user.mobile;
  const publishedEmail = sp.serviceEmail?.trim() || null;

  return {
    ...sp,
    // A service waiting for admin approval shows only on the owner's own page (BUG-099).
    serviceTypes: isOwner ? sp.serviceTypes : sp.serviceTypes.filter((st) => st.subcategory.isActive),
    // The owner's page shows their own address; anyone else gets the area and city only.
    address: isOwner ? sp.address : areaAndCityOnly(sp.address),
    servicePhone: isOwner ? sp.servicePhone : null,
    serviceEmail: isOwner ? sp.serviceEmail : null,
    publishedPhone: mobileVisible ? publishedPhone : null,
    publishedEmail,
    user: {
      ...sp.user,
      mobile: isOwner ? sp.user.mobile : null,
      email: isOwner ? sp.user.email : null,
    },
    providerKind: await resolveProviderKind(id),
    hasMenu,
    hasDateBooking,
    showCallButton,
    isBlocked,
    customFields,
    ratingAvg: round1(ragg._avg.rating),
    ratingCount: ragg._count.rating,
    events,
    posts,
    groups,
  };
}

/** Create (or update) the current user's review of a service provider. */
export async function rateServiceProvider(
  profileId: number,
  raterId: number,
  data: { rating: number; review?: string },
) {
  const profile = await prisma.profile.findUnique({
    where: { id: profileId },
    select: { id: true, userId: true },
  });
  if (!profile) throw ApiError.notFound('This provider is no longer available');
  if (profile.userId === raterId) throw ApiError.badRequest('You cannot review your own profile');

  const existing = await prisma.serviceProviderRating.findFirst({
    where: { profileId, ratedBy: raterId },
  });
  if (existing) {
    return prisma.serviceProviderRating.update({
      where: { id: existing.id },
      data: { rating: data.rating, review: data.review ?? null },
    });
  }
  const created = await prisma.serviceProviderRating.create({
    data: { profileId, ratedBy: raterId, rating: data.rating, review: data.review ?? null },
  });
  const words = data.review?.trim();
  await emitNotification({
    userId: profile.userId,
    title: 'New review',
    body: `${await nameOf(raterId)} gave you ${data.rating} star${data.rating === 1 ? '' : 's'}${words ? `: ${words.slice(0, 80)}` : ''}`,
    type: 'review',
    entityType: 'sp_profile',
    entityId: profileId,
  });
  return created;
}

/** Every review the current user has submitted, across the three entities that support one. */
export async function myReviews(userId: number) {
  const [serviceProviders, events, groups] = await Promise.all([
    prisma.serviceProviderRating.findMany({
      where: { ratedBy: userId },
      orderBy: { createdAt: 'desc' },
      include: {
        profile: {
          select: {
            id: true,
            name: true,
            photoUrl: true,
            address: { select: { fullAddress: true } },
            serviceTypes: { where: { subcategory: { isActive: true } }, include: { subcategory: true }, take: 1 },
          },
        },
      },
    }),
    prisma.eventRating.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: {
        event: {
          select: {
            id: true,
            title: true,
            photoUrl: true,
            creator: { select: { profile: { select: { name: true } } } },
          },
        },
      },
    }),
    prisma.interestGroupRating.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: {
        group: {
          select: {
            id: true,
            title: true,
            photoUrl: true,
            creator: { select: { profile: { select: { name: true } } } },
          },
        },
      },
    }),
  ]);
  return { serviceProviders, events, groups };
}
