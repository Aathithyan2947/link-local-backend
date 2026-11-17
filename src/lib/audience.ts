import { prisma } from './prisma.js';
import { ApiError } from '../utils/ApiError.js';

/**
 * Who a post, group or event is for (BUG-115: the Figma's "Post in" / "Members from").
 * Relative to the author's own address: their building (society), lane, area, or the whole
 * city. 'city' is how everything behaved before the picker existed, so it stays the default
 * for content made by older app builds.
 */
export const AUDIENCES = ['society', 'lane', 'area', 'city'] as const;
export type Audience = (typeof AUDIENCES)[number];

/** The parts of an address an audience is matched against. */
export interface AudiencePlace {
  areaId: number | null;
  apartment: string | null;
  lane1: string | null;
}

/** A member's own place. All null when they have no address yet. */
export async function memberPlace(userId: number): Promise<AudiencePlace> {
  const profile = await prisma.profile.findUnique({
    where: { userId },
    select: { address: { select: { areaId: true, apartment: true, lane1: true } } },
  });
  const address = profile?.address;
  return {
    areaId: address?.areaId ?? null,
    apartment: address?.apartment?.trim() || null,
    lane1: address?.lane1?.trim() || null,
  };
}

/**
 * A where-fragment keeping the content whose audience includes the viewer: anything for the
 * whole city (listings already limit that to the viewer's city), the viewer's own, and the
 * narrower audiences whose author lives in the viewer's area, lane or building (matched the
 * way Home's scopes match). `owner` is the relation to the author: `user` for posts,
 * `creator` for groups and events.
 */
export function audienceWhere(owner: 'user' | 'creator', viewerId: number, viewer: AudiencePlace) {
  const at = (address: Record<string, unknown>) => ({ [owner]: { profile: { address } } });
  const same = (v: string) => ({ equals: v, mode: 'insensitive' as const });
  const or: Record<string, unknown>[] = [{ audience: 'city' }, { [owner === 'user' ? 'userId' : 'creatorId']: viewerId }];
  if (viewer.areaId != null) {
    or.push({ audience: 'area', ...at({ areaId: viewer.areaId }) });
    if (viewer.lane1) or.push({ audience: 'lane', ...at({ areaId: viewer.areaId, lane1: same(viewer.lane1) }) });
    if (viewer.apartment) {
      or.push({ audience: 'society', ...at({ areaId: viewer.areaId, apartment: same(viewer.apartment) }) });
    }
  }
  return { OR: or };
}

/**
 * Refuses an audience the author's address can't express: "My Society" needs a building name
 * and "My Lane" a lane. The app only offers what the address has; this guards the API.
 */
export async function assertAudienceFits(userId: number, audience: Audience | undefined) {
  if (audience !== 'society' && audience !== 'lane') return;
  const place = await memberPlace(userId);
  if (audience === 'society' && !place.apartment) {
    throw ApiError.badRequest('Add your building name to your address to choose My Society');
  }
  if (audience === 'lane' && !place.lane1) {
    throw ApiError.badRequest('Add your lane to your address to choose My Lane');
  }
}
