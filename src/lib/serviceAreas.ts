import { prisma } from './prisma.js';

/**
 * Serviceable pincodes (2026-12-18).
 *
 * A provider's serviceable areas are the Area ids they picked in the active "pincode" question(s)
 * of the service they offer now (`SpProfileCustomField`, a JSON array of Area ids); every area
 * carries a pincode.
 *  - A provider **serves you** when one of those areas is your address's area, or has your
 *    address's pincode. Members without an address have no pincode, so nobody serves them.
 *  - A provider with **no** serviceable areas (none picked, or their service doesn't ask) is
 *    treated as remote: they turn up in every search, in any city.
 *
 * A provider list over the whole city (the City scope, or a narrower one that degrades to the
 * city) shows the providers based in your city, plus those who serve you wherever they're
 * based, plus the remote ones. Narrower scopes keep filtering by where providers are based.
 * Every list puts the providers who serve you first, each group newest first.
 */
export interface ProviderReach {
  /** Providers (profile ids) with at least one serviceable area. */
  withAreas: number[];
  /** Providers who serve the viewer: a subset of [withAreas]. */
  servingViewer: number[];
}

function areaIdsOf(value: string): number[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  } catch {
    return []; // malformed answer: no areas
  }
}

/** Which providers have serviceable areas, and which of them serve [viewerUserId]. */
export async function providerReach(viewerUserId: number): Promise<ProviderReach> {
  const [viewer, answers] = await Promise.all([
    prisma.profile.findUnique({
      where: { userId: viewerUserId },
      select: { address: { select: { areaId: true, area: { select: { pincode: true } } } } },
    }),
    prisma.spProfileCustomField.findMany({
      where: { field: { fieldType: 'pincode', isActive: true } },
      select: {
        profileId: true,
        fieldValue: true,
        field: { select: { subcategoryId: true } },
        profile: { select: { serviceTypes: { select: { subcategoryId: true } } } },
      },
    }),
  ]);

  // Only answers for a service the provider offers now: a switched service keeps its old
  // answers on file, but they no longer describe where this provider works.
  const picked = new Map<number, Set<number>>();
  for (const a of answers) {
    if (!a.profile.serviceTypes.some((s) => s.subcategoryId === a.field.subcategoryId)) continue;
    const ids = areaIdsOf(a.fieldValue);
    if (!ids.length) continue;
    const set = picked.get(a.profileId) ?? new Set<number>();
    ids.forEach((id) => set.add(id));
    picked.set(a.profileId, set);
  }

  const allIds = [...new Set([...picked.values()].flatMap((s) => [...s]))];
  const areas = allIds.length
    ? await prisma.area.findMany({ where: { id: { in: allIds } }, select: { id: true, pincode: true } })
    : [];
  const pincodeOf = new Map(areas.map((a) => [a.id, a.pincode?.trim() || null]));

  const viewerAreaId = viewer?.address?.areaId ?? null;
  const viewerPincode = viewer?.address?.area?.pincode?.trim() || null;

  const withAreas: number[] = [];
  const servingViewer: number[] = [];
  for (const [profileId, ids] of picked) {
    const existing = [...ids].filter((id) => pincodeOf.has(id)); // ids of deleted areas don't count
    if (!existing.length) continue;
    withAreas.push(profileId);
    if (viewerAreaId == null) continue;
    if (existing.some((id) => id === viewerAreaId || (viewerPincode != null && pincodeOf.get(id) === viewerPincode))) {
      servingViewer.push(profileId);
    }
  }
  return { withAreas, servingViewer };
}

/** Whether a resolved address filter (`addressScopeFilter` / `listAddressFilter`) covers the
 *  whole city rather than an area, lane or society. */
export function isCityWideFilter(addressFilter: Record<string, unknown>): boolean {
  return 'area' in addressFilter;
}

/**
 * The location part of a provider list's where: where providers are based, widened over the
 * whole city by serviceable pincodes (see the top of this file). No filter at all (a viewer
 * with no city) stays as it was.
 */
export function providerPlaceWhere(
  addressFilter: Record<string, unknown>,
  reach: ProviderReach,
): Record<string, unknown> {
  if (!Object.keys(addressFilter).length) return {};
  if (!isCityWideFilter(addressFilter)) return { address: addressFilter };
  return {
    OR: [
      { address: addressFilter },
      { id: { in: reach.servingViewer } },
      { id: { notIn: reach.withAreas } },
    ],
  };
}

/**
 * One page of the providers matching [where], those who serve the viewer first, each group
 * newest first (by [find]'s order). Pages straight across the two groups in the database.
 */
export async function servingFirstPage<T>(
  where: Record<string, unknown>,
  servingIds: number[],
  page: { skip: number; take: number },
  find: (where: Record<string, unknown>, skip: number, take: number) => Promise<T[]>,
): Promise<{ items: T[]; total: number }> {
  const serving = { AND: [where, { id: { in: servingIds } }] };
  const rest = servingIds.length ? { AND: [where, { id: { notIn: servingIds } }] } : where;
  const [servingTotal, restTotal] = await Promise.all([
    servingIds.length ? prisma.profile.count({ where: serving }) : 0,
    prisma.profile.count({ where: rest }),
  ]);
  const first = page.skip < servingTotal ? await find(serving, page.skip, page.take) : [];
  const left = page.take - first.length;
  const second = left > 0 ? await find(rest, Math.max(0, page.skip - servingTotal), left) : [];
  return { items: [...first, ...second], total: servingTotal + restTotal };
}
