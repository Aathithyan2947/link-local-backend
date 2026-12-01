import { prisma } from './prisma.js';

// Rating lookups shared by Discover and Home. They live here rather than in
// discovery.service so home.service can use them without another circular import.

/** Rounds an average to one decimal, or null when there are no ratings. */
export const round1 = (avg: number | null | undefined) =>
  avg == null ? null : Math.round(avg * 10) / 10;

/** An event's series id: the main event's id (its own id for a main event). */
export const eventSeriesId = (event: { id: number; parentEventId: number | null }) => event.parentEventId ?? event.id;

/**
 * Builds an { eventId → { avg, count } } lookup for event ratings. Reviews add up across a
 * series, so every event in it gets the series' numbers (BUG-121).
 */
export async function eventRatingMap(events: { id: number; parentEventId: number | null }[]) {
  if (events.length === 0) return new Map<number, { avg: number | null; count: number }>();
  const groups = await prisma.eventRating.groupBy({
    by: ['parentEventId'],
    where: { parentEventId: { in: [...new Set(events.map(eventSeriesId))] }, rating: { not: null } },
    _avg: { rating: true },
    _count: { rating: true },
  });
  const bySeries = new Map(
    groups.map((g) => [g.parentEventId, { avg: round1(g._avg.rating), count: g._count.rating }]),
  );
  return new Map(events.flatMap((e) => {
    const r = bySeries.get(eventSeriesId(e));
    return r ? [[e.id, r] as const] : [];
  }));
}

/** Builds a { profileId → { avg, count } } lookup for service-provider ratings. */
export async function spRatingMap(profileIds: number[]) {
  if (profileIds.length === 0) return new Map<number, { avg: number | null; count: number }>();
  const groups = await prisma.serviceProviderRating.groupBy({
    by: ['profileId'],
    where: { profileId: { in: profileIds } },
    _avg: { rating: true },
    _count: { rating: true },
  });
  return new Map(groups.map((g) => [g.profileId, { avg: round1(g._avg.rating), count: g._count.rating }]));
}
