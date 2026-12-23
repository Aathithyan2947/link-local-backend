import { prisma } from '../../lib/prisma.js';
import { readableUrl, withReadableAddress } from '../../lib/storage.js';
import { tellApproved, tellRejected, verifiedAmong } from '../../lib/verification.js';
import { creditVerifiedReferrals } from '../referrals/referrals.service.js';
import { ApiError } from '../../utils/ApiError.js';
import { buildMeta, type PaginationParams, toPrismaPagination } from '../../utils/pagination.js';
import { distanceKm, isInCityArea } from '../../lib/cityArea.js';
import { LOCALITY_LIMITS, localityText, pincode as pincodeRule } from '../../lib/localityText.js';
import { z } from 'zod';
import type {
  CreateAddressInput,
  CreateMasterInput,
  UpdateMasterInput,
  BulkMasterInput,
} from './addresses.schema.js';

/** Resolves an area id from the payload, creating one under the city if needed. */
async function resolveAreaId(input: CreateAddressInput): Promise<number> {
  if (input.areaId) {
    const area = await prisma.area.findUnique({ where: { id: input.areaId } });
    if (!area) throw ApiError.badRequest('Choose an area from the list.');
    return area.id;
  }
  const city = await prisma.city.findUnique({ where: { id: input.cityId } });
  if (!city) throw ApiError.badRequest('Choose a city from the list.');

  const areaName = input.areaName?.trim() || input.suburb?.trim() || 'General';
  const existing = await prisma.area.findFirst({
    where: { cityId: input.cityId, areaName, pincode: input.pincode ?? null },
  });
  if (existing) return existing.id;

  const created = await prisma.area.create({
    data: { cityId: input.cityId, areaName, suburb: input.suburb, pincode: input.pincode },
  });
  return created.id;
}

/** Makes [cityId] the member's primary city — and the only one: moving city must not leave
 *  the previous city marked primary alongside it. */
async function setPrimaryCity(userId: number, cityId: number) {
  await prisma.$transaction([
    prisma.userCityMembership.updateMany({
      where: { userId, cityId: { not: cityId }, isPrimary: true },
      data: { isPrimary: false },
    }),
    prisma.userCityMembership.upsert({
      where: { userId_cityId: { userId, cityId } },
      update: { isPrimary: true },
      create: { userId, cityId, isPrimary: true },
    }),
  ]);
}

/**
 * The city alone, for a member who skips the address at sign-up: Home, Discover, events and
 * groups then show that city (`resolveUserCityId` falls back to it) until they add an address.
 * Someone with an address moves city by changing the address instead.
 */
export async function setCityOnly(userId: number, cityId: number) {
  const profile = await prisma.profile.findUnique({ where: { userId }, select: { addressId: true } });
  if (!profile) throw ApiError.notFound('This profile is no longer available');
  const city = await prisma.city.findUnique({ where: { id: cityId }, select: { id: true, name: true, isActive: true } });
  if (!city || !city.isActive) {
    throw ApiError.badRequest('Pick a city from the list', { cityId: ['Pick a city from the list'] });
  }
  if (profile.addressId != null) {
    throw ApiError.conflict('You already have an address. Change your address to move city.');
  }
  await setPrimaryCity(userId, city.id);
  return { cityId: city.id, cityName: city.name };
}

export async function createAddressForUser(userId: number, input: CreateAddressInput) {
  const profile = await prisma.profile.findUnique({ where: { userId } });
  if (!profile) throw ApiError.notFound('This profile is no longer available');

  // The chosen city is authoritative: a pin outside its service area is rejected
  // here too, not only in the app, so no address is filed under the wrong city.
  const city = await prisma.city.findUnique({ where: { id: input.cityId } });
  if (!city || !city.isActive) throw ApiError.badRequest('Link Local is not available in that city');
  if (
    input.latitude != null &&
    input.longitude != null &&
    isInCityArea(city, input.latitude, input.longitude) === false
  ) {
    throw ApiError.badRequest(
      `This address is outside ${city.name}. Pick an address in ${city.name}, or change your city.`,
    );
  }

  const areaId = await resolveAreaId(input);

  // The user's private address keeps their building/flat + exact pin; it is usable
  // immediately (no admin gate). The shared locality is queued into the Address Master
  // separately, where it waits for approval before being suggested to other users.
  const address = await prisma.address.create({
    data: {
      areaId,
      flatWing: input.flatWing,
      apartment: input.apartment,
      lane1: input.lane1,
      lane2: input.lane2,
      fullAddress: input.fullAddress,
      latitude: input.latitude,
      longitude: input.longitude,
      accuracyM: input.accuracyM,
      locationSource: input.locationSource,
      googlePlaceId: input.googlePlaceId,
      geocodedAt: input.latitude != null ? new Date() : undefined,
    },
  });

  await prisma.profile.update({ where: { id: profile.id }, data: { addressId: address.id } });

  // The address's city is the primary one.
  await setPrimaryCity(userId, input.cityId);

  // Verification belongs to an address: proofs approved for the previous one say nothing
  // about this one, so a changed address starts unverified until a new proof is approved.
  // (The old address and its proofs are kept for the record.)
  if (profile.addressId != null) {
    await prisma.user.update({ where: { id: userId }, data: { isVerified: false } });
  }

  // Feed the locality (building/complex name + lane/area, never the flat) into the Address
  // Master — reuse an approved match or queue a new pending one. Never blocks the user.
  // The complex name is included so a brand-new "Other" building the user types is captured
  // and surfaces in the admin for verification/approval (instead of silently dropped).
  await upsertMasterFromSubmission({
    cityId: input.cityId,
    complex: input.apartment,
    lane1: input.lane1,
    lane2: input.lane2,
    area: input.areaName,
    suburb: input.suburb,
    pincode: input.pincode,
    latitude: input.latitude,
    longitude: input.longitude,
    googlePlaceId: input.googlePlaceId,
    userId,
  });

  return withReadableAddress(
    await prisma.address.findUnique({
      where: { id: address.id },
      include: { area: { include: { city: true } }, verificationDocs: true },
    }),
  );
}

export async function getMyAddress(userId: number) {
  const profile = await prisma.profile.findUnique({
    where: { userId },
    include: {
      address: { include: { area: { include: { city: true } }, verificationDocs: true } },
    },
  });
  return withReadableAddress(profile?.address ?? null);
}

export async function addVerificationDoc(params: {
  userId: number;
  docType: string;
  docUrl: string;
  description?: string;
}) {
  const address = await getMyAddress(params.userId);
  if (!address) throw ApiError.badRequest('Add an address before uploading proof');

  const doc = await prisma.addressVerificationDoc.create({
    data: {
      addressId: address.id,
      cityId: address.area.cityId,
      docType: params.docType,
      description: params.description,
      docUrl: params.docUrl,
      status: 'pending',
    },
  });
  return { ...doc, docUrl: readableUrl(doc.docUrl) };
}

/**
 * Guarantees the "Other" document type is enabled for a city (idempotent). "Other" is always
 * available to members in every city, and any "Other" proof always goes through admin
 * verification (uploaded as pending). Existing rows are left as-is so an admin can still
 * deactivate it deliberately.
 */
export async function ensureCityOtherDocType(cityId: number) {
  await prisma.cityAllowedDocType.upsert({
    where: { cityId_docType: { cityId, docType: 'other' } },
    update: {},
    create: { cityId, docType: 'other', isActive: true },
  });
}

/**
 * Deletes a city safely. Admin-only config rows (allowed doc types, address-form fields) are
 * removed first so an otherwise-empty city can be deleted; if the city still has real data
 * (areas, members, addresses, master localities), the FK blocks it and we surface a clear
 * message asking the admin to deactivate it instead of a 500 / broken page.
 */
export async function deleteCity(cityId: number) {
  const city = await prisma.city.findUnique({ where: { id: cityId } });
  if (!city) throw ApiError.notFound('City not found');

  try {
    // Atomic: if the city can't be deleted (real data still references it), the config
    // deletions roll back too — so a blocked delete never wipes the city's doc types / form.
    await prisma.$transaction(async (tx) => {
      await tx.cityAllowedDocType.deleteMany({ where: { cityId } });
      await tx.cityAddressField.deleteMany({ where: { cityId } });
      await tx.city.delete({ where: { id: cityId } });
    });
  } catch (e) {
    const code = (e as { code?: string }).code;
    const msg = String((e as { message?: string }).message ?? '');
    const isFk = code === 'P2003' || code === 'P2014' || /foreign key|constraint|violates|2350[0-9]|23001/i.test(msg);
    if (isFk) {
      throw ApiError.conflict(
        "This city has members, areas or addresses linked to it, so it can't be deleted. Deactivate it instead.",
      );
    }
    throw e;
  }
  return { id: cityId, deleted: true };
}

/**
 * Directory autocomplete powering the app's address search. Suggestions come ONLY from the
 * approved Address Master (deduped localities/lanes) — never from per-user building names.
 */
export async function searchDirectory(q: string, cityId?: number) {
  const term = q.trim();
  if (term.length < 2) return { localities: [] };

  const rows = await prisma.addressMaster.findMany({
    where: {
      status: 'approved',
      ...(cityId != null && { cityId }),
      OR: [
        { complex: { contains: term, mode: 'insensitive' } },
        { lane1: { contains: term, mode: 'insensitive' } },
        { lane2: { contains: term, mode: 'insensitive' } },
        { area: { contains: term, mode: 'insensitive' } },
        { suburb: { contains: term, mode: 'insensitive' } },
        { pincode: { contains: term, mode: 'insensitive' } },
      ],
    },
    include: { city: { select: { name: true, state: true } } },
    orderBy: [{ complex: 'asc' }, { lane2: 'asc' }, { lane1: 'asc' }],
    take: 15,
  });

  return {
    localities: rows.map((m) => ({
      masterId: m.id,
      cityId: m.cityId,
      // Building/complex name — the app fills this into the building field on selection.
      complex: m.complex,
      lane1: m.lane1,
      lane2: m.lane2,
      area: m.area,
      suburb: m.suburb,
      pincode: m.pincode,
      latitude: m.latitude ? Number(m.latitude) : null,
      longitude: m.longitude ? Number(m.longitude) : null,
      city: m.city.name,
      state: m.city.state,
    })),
  };
}

// ── Address Master: geo lookup + submission queue ────────────
const EARTH_RADIUS_KM = 6371;

export interface NearbyMaster {
  masterId: number;
  cityId: number;
  lane1: string | null;
  lane2: string | null;
  area: string | null;
  suburb: string | null;
  pincode: string | null;
  city: string;
  state: string | null;
  latitude: number | null;
  longitude: number | null;
  distanceKm: number;
}

/**
 * Maps a GPS pin to the nearest APPROVED Address Master localities within `radiusKm`
 * (default 2 km), nearest first. Uses a Haversine raw query with a bounding-box pre-filter
 * so it works on plain PostgreSQL (no PostGIS).
 */
export async function findNearbyMaster(
  lat: number,
  lng: number,
  radiusKm = 2,
): Promise<NearbyMaster[]> {
  // Bounding box to let the planner use the lat/lng before computing Haversine.
  const latDelta = radiusKm / 111.32; // ~km per degree latitude
  const cosLat = Math.cos((lat * Math.PI) / 180);
  const lngDelta = radiusKm / (111.32 * (Math.abs(cosLat) < 1e-6 ? 1e-6 : cosLat));

  const rows = await prisma.$queryRaw<
    Array<{
      id: number;
      city_id: number;
      lane1: string | null;
      lane2: string | null;
      area: string | null;
      suburb: string | null;
      pincode: string | null;
      latitude: string | null;
      longitude: string | null;
      city_name: string;
      state: string | null;
      distance_km: number;
    }>
  >`
    SELECT * FROM (
      SELECT m.id, m.city_id, m.lane1, m.lane2, m.area, m.suburb, m.pincode,
             m.latitude, m.longitude, c.name AS city_name, c.state,
             ${EARTH_RADIUS_KM} * 2 * ASIN(SQRT(
               POWER(SIN(RADIANS(CAST(m.latitude AS DOUBLE PRECISION) - ${lat}) / 2), 2) +
               COS(RADIANS(${lat})) * COS(RADIANS(CAST(m.latitude AS DOUBLE PRECISION))) *
               POWER(SIN(RADIANS(CAST(m.longitude AS DOUBLE PRECISION) - ${lng}) / 2), 2)
             )) AS distance_km
      FROM address_master m
      JOIN cities c ON c.id = m.city_id
      WHERE m.status = 'approved'
        AND m.latitude IS NOT NULL AND m.longitude IS NOT NULL
        AND CAST(m.latitude AS DOUBLE PRECISION) BETWEEN ${lat - latDelta} AND ${lat + latDelta}
        AND CAST(m.longitude AS DOUBLE PRECISION) BETWEEN ${lng - lngDelta} AND ${lng + lngDelta}
    ) sub
    WHERE sub.distance_km <= ${radiusKm}
    ORDER BY sub.distance_km ASC
    LIMIT 5
  `;

  return rows.map((r) => ({
    masterId: r.id,
    cityId: r.city_id,
    lane1: r.lane1,
    lane2: r.lane2,
    area: r.area,
    suburb: r.suburb,
    pincode: r.pincode,
    city: r.city_name,
    state: r.state,
    latitude: r.latitude != null ? Number(r.latitude) : null,
    longitude: r.longitude != null ? Number(r.longitude) : null,
    distanceKm: Number(r.distance_km),
  }));
}

interface MasterSubmission {
  cityId: number;
  complex?: string;
  lane1?: string;
  lane2?: string;
  area?: string;
  suburb?: string;
  pincode?: string;
  latitude?: number;
  longitude?: number;
  googlePlaceId?: string;
  userId?: number;
}

/** A same-named building further than this from the pin is a different building. */
const SAME_BUILDING_KM = 0.5;

/**
 * Reuses an existing Address Master row that already covers this locality, otherwise queues
 * a new PENDING entry for admin approval. Pending entries are not suggested/autofilled until
 * approved. De-duplication is by:
 *   (a) the same building: a row in the same city whose building name matches ignoring case,
 *       spacing and punctuation, in ANY status, unless its pincode differs or its pin is more
 *       than SAME_BUILDING_KM away. Members type the area or a landmark in many ways, so these
 *       fields don't split a building (BUG-116).
 *   (b) for a submission with no building name, a nearby APPROVED locality within ~0.3 km.
 *       A named building never matches by distance alone: it would vanish into a neighbouring
 *       approved building and never reach the admin's queue (BUG-119).
 *   (c) a case-insensitive match on the full locality key
 *       (complex + lane1 + lane2 + area + suburb + pincode) in the same city, ANY status.
 * Returns the matched/created master, or null when there isn't enough locality information
 * to record.
 */
export async function upsertMasterFromSubmission(input: MasterSubmission) {
  const norm = (s?: string) => s?.trim() || undefined;
  const complex = norm(input.complex);
  const lane1 = norm(input.lane1);
  const lane2 = norm(input.lane2);
  const area = norm(input.area);
  const suburb = norm(input.suburb);
  const pincode = norm(input.pincode);
  const hasPin = input.latitude != null && input.longitude != null;

  // Nothing meaningful to record as a locality.
  if (!complex && !lane1 && !lane2 && !area && !suburb) return null;

  // (a) Same building. Both sides go through the same normalisation in SQL; approved rows
  // first, then pending, then rejected.
  if (complex) {
    const named = await prisma.$queryRaw<
      Array<{ id: number; pincode: string | null; latitude: string | null; longitude: string | null }>
    >`
      SELECT id, pincode, latitude, longitude FROM address_master
      WHERE city_id = ${input.cityId}
        AND complex IS NOT NULL
        AND btrim(regexp_replace(lower(complex), '[^[:alnum:]]+', ' ', 'g'))
          = btrim(regexp_replace(lower(${complex}), '[^[:alnum:]]+', ' ', 'g'))
      ORDER BY CASE status WHEN 'approved' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, id
    `;
    const same = named.find(
      (m) =>
        !(pincode && m.pincode && m.pincode.trim() !== pincode) &&
        !(
          hasPin &&
          m.latitude != null &&
          m.longitude != null &&
          distanceKm(input.latitude!, input.longitude!, Number(m.latitude), Number(m.longitude)) > SAME_BUILDING_KM
        ),
    );
    if (same) return prisma.addressMaster.findUnique({ where: { id: same.id } });
  }

  // (b) Geographic match for a locality without a building: an approved one within ~0.3 km.
  if (!complex && hasPin) {
    const near = await findNearbyMaster(input.latitude!, input.longitude!, 0.3);
    const sameCity = near.find((n) => n.cityId === input.cityId);
    if (sameCity) return prisma.addressMaster.findUnique({ where: { id: sameCity.masterId } });
  }

  // (c) Attribute match on the full locality key, case-insensitive, across ANY status.
  // A field absent in the submission must match a NULL value in the row.
  const eq = (v?: string) => (v == null ? null : { equals: v, mode: 'insensitive' as const });
  const existing = await prisma.addressMaster.findFirst({
    where: {
      cityId: input.cityId,
      complex: eq(complex),
      lane1: eq(lane1),
      lane2: eq(lane2),
      area: eq(area),
      suburb: eq(suburb),
      pincode: eq(pincode),
    },
  });
  if (existing) return existing;

  // (d) Genuinely new locality → queue as pending for admin approval.
  return prisma.addressMaster.create({
    data: {
      cityId: input.cityId,
      complex,
      lane1,
      lane2,
      area,
      suburb,
      pincode,
      latitude: input.latitude,
      longitude: input.longitude,
      googlePlaceId: input.googlePlaceId,
      status: 'pending',
      source: 'user',
      submittedBy: input.userId,
    },
  });
}

/** Admin: list address-proof documents for review. */
export async function listAddressDocs(params: { page: number; pageSize: number; status?: string }) {
  const where: Record<string, unknown> = {};
  if (params.status && params.status !== 'all') where.status = params.status;

  const [rows, total] = await Promise.all([
    prisma.addressVerificationDoc.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (params.page - 1) * params.pageSize,
      take: params.pageSize,
      include: {
        address: {
          include: {
            area: { include: { city: { select: { name: true } } } },
            profiles: { select: { name: true, user: { select: { id: true, mobile: true } } } },
          },
        },
      },
    }),
    prisma.addressVerificationDoc.count({ where }),
  ]);

  const items = rows.map((d) => ({
    id: d.id,
    docType: d.docType,
    description: d.description,
    docUrl: readableUrl(d.docUrl),
    status: d.status ?? 'pending',
    createdAt: d.createdAt,
    userName: d.address.profiles[0]?.name ?? '—',
    userId: d.address.profiles[0]?.user.id ?? null,
    fullAddress: d.address.fullAddress,
    city: d.address.area.city.name,
  }));
  return { items, meta: buildMeta(params.page, params.pageSize, total) };
}

export async function reviewAddressDoc(docId: number, status: 'approved' | 'rejected', adminId: number) {
  const before = await prisma.addressVerificationDoc.findUnique({ where: { id: docId }, select: { status: true } });
  const doc = await prisma.addressVerificationDoc.update({
    where: { id: docId },
    data: { status, reviewedBy: adminId, reviewedAt: new Date() },
    include: { address: { include: { profiles: true } } },
  });

  // Keep the member's verification status in sync with their address proofs: a member is
  // verified only while at least one APPROVED proof exists. So approving verifies them, and
  // rejecting un-verifies them (unless another approved proof remains). Re-uploading a fresh
  // proof after a rejection creates a new pending doc that can be approved to re-verify.
  const approvedCount = await prisma.addressVerificationDoc.count({
    where: { addressId: doc.addressId, status: 'approved' },
  });
  const userIds = doc.address.profiles.map((p) => p.userId);
  if (userIds.length) {
    const verified = await verifiedAmong(userIds);
    await prisma.user.updateMany({
      where: { id: { in: userIds } },
      data: { isVerified: approvedCount > 0 },
    });
    for (const userId of userIds) {
      if (approvedCount > 0 && !verified.has(userId)) await tellApproved(userId);
      if (approvedCount === 0 && status === 'rejected' && before?.status !== 'rejected') await tellRejected(userId);
    }
    // Verified members' referrers earn their points.
    if (approvedCount > 0) await creditVerifiedReferrals(userIds);
  }
  return doc;
}

// ── Admin: Address Master management ─────────────────────────

function masterToItem(m: {
  id: number;
  complex: string | null;
  lane1: string | null;
  lane2: string | null;
  area: string | null;
  suburb: string | null;
  pincode: string | null;
  latitude: unknown;
  longitude: unknown;
  status: string;
  source: string;
  createdAt: Date;
  city: { name: string; state: string | null };
}) {
  return {
    id: m.id,
    complex: m.complex,
    lane1: m.lane1,
    lane2: m.lane2,
    area: m.area,
    suburb: m.suburb,
    pincode: m.pincode,
    latitude: m.latitude != null ? Number(m.latitude) : null,
    longitude: m.longitude != null ? Number(m.longitude) : null,
    status: m.status,
    source: m.source,
    city: m.city.name,
    state: m.city.state,
    createdAt: m.createdAt,
  };
}

/**
 * Admin "Address Master" listing — deduped localities with their approval status.
 * Intentionally exposes NO user / building / flat information.
 */
export async function listMaster(params: PaginationParams & { q?: string; status?: string; cityId?: number }) {
  const where: Record<string, unknown> = {};
  if (params.status && params.status !== 'all') where.status = params.status;
  if (params.cityId) where.cityId = params.cityId;
  if (params.q) {
    where.OR = [
      { complex: { contains: params.q, mode: 'insensitive' } },
      { lane1: { contains: params.q, mode: 'insensitive' } },
      { lane2: { contains: params.q, mode: 'insensitive' } },
      { area: { contains: params.q, mode: 'insensitive' } },
      { suburb: { contains: params.q, mode: 'insensitive' } },
      { pincode: { contains: params.q, mode: 'insensitive' } },
      { city: { name: { contains: params.q, mode: 'insensitive' } } },
    ];
  }

  const [rows, total] = await Promise.all([
    prisma.addressMaster.findMany({
      where,
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      ...toPrismaPagination(params),
      include: { city: { select: { name: true, state: true } } },
    }),
    prisma.addressMaster.count({ where }),
  ]);

  return { items: rows.map(masterToItem), meta: buildMeta(params.page, params.pageSize, total) };
}

/** Approve / reject a pending (or any) Address Master locality. */
export async function reviewMaster(id: number, status: 'approved' | 'rejected', adminId: number) {
  return prisma.addressMaster.update({
    where: { id },
    data: { status, reviewedBy: adminId, reviewedAt: new Date() },
    select: { id: true, status: true },
  });
}

/**
 * Removes a master locality. Members' own addresses are separate rows and stay as they are;
 * the locality just stops being suggested, and a later submission of it queues it again.
 */
export async function deleteMaster(id: number) {
  return prisma.addressMaster.delete({ where: { id }, select: { id: true } });
}

/** Approve, reject or delete several master localities at once (BUG-110). */
export async function bulkMaster(input: BulkMasterInput, adminId: number) {
  const where = { id: { in: input.ids } };
  if (input.action === 'delete') {
    const { count } = await prisma.addressMaster.deleteMany({ where });
    return { count };
  }
  const status = input.action === 'approve' ? 'approved' : 'rejected';
  const { count } = await prisma.addressMaster.updateMany({
    where,
    data: { status, reviewedBy: adminId, reviewedAt: new Date() },
  });
  return { count };
}

/** Admin-created master locality (created already approved). */
export async function createMaster(input: CreateMasterInput, adminId: number) {
  const city = await prisma.city.findUnique({ where: { id: input.cityId } });
  if (!city) throw ApiError.badRequest('Choose a city from the list.');
  const created = await prisma.addressMaster.create({
    data: {
      cityId: input.cityId,
      complex: input.complex?.trim() || undefined,
      lane1: input.lane1?.trim() || undefined,
      lane2: input.lane2?.trim() || undefined,
      area: input.area?.trim() || undefined,
      suburb: input.suburb?.trim() || undefined,
      pincode: input.pincode?.trim() || undefined,
      latitude: input.latitude,
      longitude: input.longitude,
      status: 'approved',
      source: 'admin',
      reviewedBy: adminId,
      reviewedAt: new Date(),
    },
    include: { city: { select: { name: true, state: true } } },
  });
  return masterToItem(created);
}

/** Edit a master locality's fields. */
export async function updateMaster(id: number, input: UpdateMasterInput) {
  if (input.cityId) {
    const city = await prisma.city.findUnique({ where: { id: input.cityId } });
    if (!city) throw ApiError.badRequest('Choose a city from the list.');
  }
  const updated = await prisma.addressMaster.update({
    where: { id },
    data: {
      cityId: input.cityId,
      complex: input.complex,
      lane1: input.lane1,
      lane2: input.lane2,
      area: input.area,
      suburb: input.suburb,
      pincode: input.pincode,
      latitude: input.latitude,
      longitude: input.longitude,
    },
    include: { city: { select: { name: true, state: true } } },
  });
  return masterToItem(updated);
}

// ── Per-city address-form configuration (PRD) ────────────────
export interface AddressFieldConfig {
  fieldKey: string;
  label: string;
  isRequired: boolean;
  isVisible: boolean;
  sortOrder: number;
}

/** Canonical address fields + sensible defaults (used when a city has no config). */
export const DEFAULT_ADDRESS_FIELDS: AddressFieldConfig[] = [
  { fieldKey: 'flat_wing', label: 'Flat No. / Wing / House / Plot', isRequired: true, isVisible: true, sortOrder: 1 },
  { fieldKey: 'building', label: 'Building / Apartment name', isRequired: false, isVisible: true, sortOrder: 2 },
  { fieldKey: 'lane1', label: 'Lane 1', isRequired: false, isVisible: true, sortOrder: 3 },
  { fieldKey: 'lane2', label: 'Lane 2', isRequired: false, isVisible: true, sortOrder: 4 },
  { fieldKey: 'area', label: 'Area', isRequired: true, isVisible: true, sortOrder: 5 },
  { fieldKey: 'suburb', label: 'Suburb', isRequired: false, isVisible: true, sortOrder: 6 },
  { fieldKey: 'pincode', label: 'Pincode', isRequired: true, isVisible: true, sortOrder: 7 },
];

/** Effective field config for a city — its saved rows, or the defaults if none. */
export async function getCityAddressFields(cityId: number): Promise<AddressFieldConfig[]> {
  const rows = await prisma.cityAddressField.findMany({
    where: { cityId },
    orderBy: { sortOrder: 'asc' },
  });
  if (rows.length === 0) return DEFAULT_ADDRESS_FIELDS;
  return rows.map((r) => ({
    fieldKey: r.fieldKey,
    label: r.label,
    isRequired: r.isRequired,
    isVisible: r.isVisible,
    sortOrder: r.sortOrder,
  }));
}

/** Replaces a city's address-form config. */
export async function saveCityAddressFields(cityId: number, fields: AddressFieldConfig[]) {
  const city = await prisma.city.findUnique({ where: { id: cityId } });
  if (!city) throw ApiError.badRequest('Choose a city from the list.');

  await prisma.$transaction([
    prisma.cityAddressField.deleteMany({ where: { cityId } }),
    prisma.cityAddressField.createMany({
      data: fields.map((f, i) => ({
        cityId,
        fieldKey: f.fieldKey,
        label: f.label,
        isRequired: f.isRequired ?? false,
        isVisible: f.isVisible ?? true,
        sortOrder: f.sortOrder ?? i + 1,
      })),
    }),
  ]);
  return getCityAddressFields(cityId);
}

/**
 * The spreadsheet format the importer reads, shown to admins (and downloadable as a sample
 * .xlsx) so their sheet matches. Header matching ignores case; `aliases` are also accepted.
 */
export const IMPORT_FORMAT = {
  columns: [
    { header: 'City', required: true, note: 'Must match an existing city (any letter case)', aliases: [] },
    { header: 'Complex Name', required: false, note: 'Building / complex name', aliases: ['complex', 'apartment', 'building'] },
    { header: 'Lane 1', required: false, note: 'At least one of Lane 1, Lane 2, Area or Suburb', aliases: ['lane1'] },
    { header: 'Lane 2', required: false, note: '', aliases: ['lane2', 'locality'] },
    { header: 'Area', required: false, note: '', aliases: [] },
    { header: 'Suburb', required: false, note: '', aliases: [] },
    { header: 'Pincode', required: false, note: '6 digits, not starting with 0', aliases: ['pin code', 'zip'] },
    { header: 'Latitude', required: false, note: 'Optional; with Longitude, powers 2 km nearby autofill', aliases: ['lat'] },
    { header: 'Longitude', required: false, note: 'Optional; give both or neither', aliases: ['lng', 'long'] },
  ],
  sampleRows: [
    {
      City: 'Mumbai', 'Complex Name': 'Sudarshan Sky Garden', 'Lane 1': 'Ghodbunder Road', 'Lane 2': 'Anand Nagar',
      Area: 'Sai Nagar', Suburb: 'Thane West', Pincode: '400615', Latitude: 19.2652467, Longitude: 72.9670021,
    },
    {
      City: 'Mumbai', 'Complex Name': 'Sea View Palace', 'Lane 1': 'Pali Hill Road', 'Lane 2': '',
      Area: 'Pali Hill', Suburb: 'Bandra West', Pincode: '400050', Latitude: '', Longitude: '',
    },
  ] as Array<Record<string, string | number>>,
};

const MAX_REPORTED_ERRORS = 50;

/**
 * Bulk-import localities into the Address Master from a parsed spreadsheet (see
 * IMPORT_FORMAT). Each row becomes an APPROVED master locality in an existing city; rows are
 * deduped by (city, complex, lane1, lane2). Every skipped row is reported with its reason.
 */
/** One spreadsheet row's locality fields: each optional, but held to the shared rules. */
const importRowSchema = z.object({
  complex: localityText('Complex / Building name', LOCALITY_LIMITS.complex).optional(),
  lane1: localityText('Lane 1', LOCALITY_LIMITS.text).optional(),
  lane2: localityText('Lane 2', LOCALITY_LIMITS.text).optional(),
  area: localityText('Area', LOCALITY_LIMITS.text).optional(),
  suburb: localityText('Suburb', LOCALITY_LIMITS.text).optional(),
  pincode: pincodeRule().optional(),
});

export async function importAddresses(
  rows: Array<Record<string, unknown>>,
): Promise<{ created: number; skipped: number; errors: string[] }> {
  const errors: string[] = [];
  let created = 0;
  let skipped = 0;
  // Sheet row numbers: the header is row 1, so data row i is row i + 2.
  const skip = (i: number, reason: string) => {
    skipped++;
    if (errors.length < MAX_REPORTED_ERRORS) errors.push(`Row ${i + 2}: ${reason}`);
  };

  const pick = (r: Record<string, unknown>, keys: string[]): string => {
    for (const k of Object.keys(r)) {
      if (keys.some((want) => k.trim().toLowerCase() === want)) {
        const v = r[k];
        if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
      }
    }
    return '';
  };

  // Unknown cities are skipped, never created: a typo like "Mumbia" must not add a city.
  const cityCache = new Map<string, number | null>();
  const seen = new Map<string, number>(); // dedupe key → sheet row it first appeared on

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const cityName = pick(r, ['city']);
    const raw = {
      complex: pick(r, ['complex name', 'complex', 'apartment', 'building']),
      lane1: pick(r, ['lane 1', 'lane1']),
      lane2: pick(r, ['lane 2', 'lane2', 'locality']),
      area: pick(r, ['area']),
      suburb: pick(r, ['suburb']),
      pincode: pick(r, ['pincode', 'pin code', 'zip']),
    };
    const latRaw = pick(r, ['latitude', 'lat']);
    const lngRaw = pick(r, ['longitude', 'lng', 'long']);

    // Blank rows (e.g. trailing ones Excel keeps) are ignored, not counted as skipped.
    if (!cityName && Object.values(raw).every((v) => !v) && !latRaw && !lngRaw) continue;
    if (!cityName) {
      skip(i, 'City is required');
      continue;
    }
    if (!raw.lane1 && !raw.lane2 && !raw.area && !raw.suburb) {
      skip(i, 'Needs at least one of Lane 1, Lane 2, Area or Suburb');
      continue;
    }

    // Same length/character rules as the Add Locality form; a bad row is skipped, with the
    // reason reported, rather than entering the directory.
    const checked = importRowSchema.safeParse(
      Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== '')),
    );
    if (!checked.success) {
      skip(i, checked.error.issues[0]?.message ?? 'invalid value');
      continue;
    }
    const { complex = '', lane1 = '', lane2 = '', area = '', suburb = '', pincode = '' } = checked.data;

    // Coordinates are optional, but must come as a valid pair.
    let latitude: number | undefined;
    let longitude: number | undefined;
    if (latRaw || lngRaw) {
      latitude = Number(latRaw);
      longitude = Number(lngRaw);
      if (!latRaw || !lngRaw) {
        skip(i, 'Give both Latitude and Longitude, or neither');
        continue;
      }
      if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
        skip(i, 'Latitude must be a number between -90 and 90');
        continue;
      }
      if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
        skip(i, 'Longitude must be a number between -180 and 180');
        continue;
      }
    }

    try {
      const cityKey = cityName.toLowerCase();
      if (!cityCache.has(cityKey)) {
        const city = await prisma.city.findFirst({ where: { name: { equals: cityName, mode: 'insensitive' } } });
        cityCache.set(cityKey, city?.id ?? null);
      }
      const cityId = cityCache.get(cityKey);
      if (!cityId) {
        skip(i, `Unknown city "${cityName}"`);
        continue;
      }

      const dedupeKey = `${cityId}|${complex.toLowerCase()}|${lane1.toLowerCase()}|${lane2.toLowerCase()}`;
      const firstRow = seen.get(dedupeKey);
      if (firstRow != null) {
        skip(i, `Duplicate of row ${firstRow + 2}`);
        continue;
      }
      seen.set(dedupeKey, i);

      const existing = await prisma.addressMaster.findFirst({
        where: {
          cityId,
          complex: complex ? { equals: complex, mode: 'insensitive' } : null,
          lane1: lane1 ? { equals: lane1, mode: 'insensitive' } : null,
          lane2: lane2 ? { equals: lane2, mode: 'insensitive' } : null,
        },
      });
      if (existing) {
        skip(i, 'Already in the Address Master');
        continue;
      }

      await prisma.addressMaster.create({
        data: {
          cityId,
          complex: complex || undefined,
          lane1: lane1 || undefined,
          lane2: lane2 || undefined,
          area: area || undefined,
          suburb: suburb || undefined,
          pincode: pincode || undefined,
          latitude,
          longitude,
          status: 'approved',
          source: 'import',
        },
      });
      created++;
    } catch (e) {
      skip(i, (e as Error).message);
    }
  }

  return { created, skipped, errors };
}
