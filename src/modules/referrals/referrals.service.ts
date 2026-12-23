import { prisma } from '../../lib/prisma.js';
import { bumpUserStats } from '../../lib/stats.js';
import { logger } from '../../lib/logger.js';
import { emitNotification } from '../../lib/notify.js';
import { eventStartsAt, todayInIndia } from '../../lib/eventTiming.js';
import { ApiError } from '../../utils/ApiError.js';
// Circular with home.service (which imports pointsPerReferralFor): safe, both only call each
// other at request time.
import { resolveUserCityId } from '../home/home.service.js';

/**
 * Points a referral earns when no admin setting applies. The admin portal sets them per city
 * and for all cities (`city_referral_points`, seeded with this value).
 */
export const DEFAULT_POINTS_PER_REFERRAL = 150;

/** Max invites a single member can send per day. */
export const DAILY_REFERRAL_LIMIT = 500;

/** Signed up with the code, waiting to be verified before the referrer earns points. */
const SIGNED_UP = 'partial_registration';
/** Verified: the referrer has earned the points. */
const VERIFIED = 'complete_registration';

/** When today began in India: the day a share is counted in. */
const startOfIndiaDay = () => eventStartsAt(todayInIndia(), null);

/**
 * Points a referral earns [referrerId] now: their city's setting, else the one for all cities.
 * The referrer's city, so what Home promises them is what they get.
 */
export async function pointsPerReferralFor(referrerId: number): Promise<number> {
  // Their primary city: the address's, or the one picked without an address (sign-up "Skip").
  const cityId = await resolveUserCityId(referrerId);
  const settings = await prisma.cityReferralPoint.findMany({
    where: { isActive: true, OR: [{ cityId: null }, ...(cityId != null ? [{ cityId }] : [])] },
    orderBy: { id: 'desc' },
    select: { cityId: true, pointsPerReferral: true },
  });
  const setting = settings.find((r) => r.cityId != null) ?? settings.find((r) => r.cityId == null);
  return setting?.pointsPerReferral ?? DEFAULT_POINTS_PER_REFERRAL;
}

export async function myReferrals(userId: number) {
  const [user, invitedCount, registeredCount, stats, cap, referred, pointsPerReferral] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { referralCode: true } }),
    // Invites shared, any way (BUG-050: whether a message was then sent can't be known), and
    // friends who joined with the code: they got it somehow, so this never reads below
    // Registered (BUG-127).
    prisma.referral.count({ where: { referrerId: userId } }),
    prisma.referral.count({ where: { referrerId: userId, status: { in: [SIGNED_UP, VERIFIED] } } }),
    prisma.userStats.findUnique({ where: { userId }, select: { referralPointsBalance: true } }),
    prisma.referralDailyCap.findUnique({ where: { userId_capDate: { userId, capDate: todayInIndia() } } }),
    prisma.referral.findMany({
      where: { referrerId: userId },
      orderBy: { id: 'desc' },
      include: { referredUser: { select: { profile: { select: { name: true } } } } },
    }),
    pointsPerReferralFor(userId),
  ]);

  return {
    inviteCode: user.referralCode,
    invitedCount,
    registeredCount,
    pointsBalance: stats?.referralPointsBalance ?? 0,
    pointsPerReferral,
    dailyLimit: DAILY_REFERRAL_LIMIT,
    dailySent: cap?.referralsSent ?? 0,
    referred: referred.map((r) => ({
      // `name` stays a ready-to-show label for older app builds; newer ones use the parts.
      name: r.referredName ?? r.referredUser?.profile?.name ?? r.referredPhone ?? 'Member',
      invitedName: r.referredName,
      phone: r.referredPhone, // the number the member typed (never a sign-up's own number)
      profileName: r.referredUser?.profile?.name ?? null,
      status: r.status,
      createdAt: r.createdAt,
      registeredAt: r.registeredAt,
      pointsCredited: r.pointsCredited,
      pointsCreditedAt: r.pointsCreditedAt,
    })),
  };
}

export async function sendInvite(
  userId: number,
  input: { name?: string; phone?: string; channel?: string },
) {
  // Copying the code again the same day is one share (BUG-127), so tapping Copy twice
  // doesn't count twice (BUG-050).
  if (input.channel === 'copy' && !input.phone) {
    const copiedToday = await prisma.referral.findFirst({
      where: { referrerId: userId, sharingChannel: 'copy', referredPhone: null, createdAt: { gte: startOfIndiaDay() } },
      orderBy: { id: 'desc' },
    });
    if (copiedToday) return copiedToday;
  }

  // Inviting a number again refreshes that invite (BUG-050): no second row, and today's
  // limit isn't used again.
  if (input.phone) {
    const earlier = await prisma.referral.findFirst({
      where: { referrerId: userId, referredPhone: input.phone },
      orderBy: { id: 'desc' },
    });
    if (earlier) {
      return prisma.referral.update({
        where: { id: earlier.id },
        data: {
          referredName: input.name ?? earlier.referredName,
          sharingChannel: input.channel ?? earlier.sharingChannel,
        },
      });
    }
  }

  // The day is India's, not the server's.
  const capDate = todayInIndia();
  const cap = await prisma.referralDailyCap.findUnique({ where: { userId_capDate: { userId, capDate } } });
  if ((cap?.referralsSent ?? 0) >= DAILY_REFERRAL_LIMIT) {
    throw ApiError.badRequest(`You've reached today's referral limit of ${DAILY_REFERRAL_LIMIT}.`);
  }

  await prisma.referralDailyCap.upsert({
    where: { userId_capDate: { userId, capDate } },
    update: { referralsSent: { increment: 1 } },
    create: { userId, capDate, referralsSent: 1 },
  });

  return prisma.referral.create({
    data: {
      referrerId: userId,
      referredName: input.name,
      referredPhone: input.phone,
      sharingChannel: input.channel,
      status: 'sent',
    },
  });
}

/**
 * Records a sign-up with [referrerId]'s code (at registration, or the code added at "Verify your
 * Address"). It moves on the invite sent to their number if there is one, else the latest
 * share without a number (Copy or "Share another way", BUG-127), so one share and the friend
 * who came from it are one referral; otherwise the sign-up is recorded on its own. The
 * referrer earns the points once the new member is verified (`creditVerifiedReferrals`), not
 * now: a second SIM mustn't be enough to earn them (decided 2026-11-30).
 * Best-effort: referral bookkeeping must never block registration.
 */
export async function recordReferralSignUp(
  referrerId: number,
  newUser: { id: number; mobile: string | null },
): Promise<void> {
  try {
    const share =
      (newUser.mobile
        ? await prisma.referral.findFirst({
            where: { referrerId, referredPhone: newUser.mobile, status: 'sent' },
            orderBy: { id: 'desc' },
          })
        : null) ??
      (await prisma.referral.findFirst({
        where: { referrerId, referredPhone: null, referredUserId: null, status: 'sent' },
        orderBy: { id: 'desc' },
      }));

    const signedUp = { referredUserId: newUser.id, status: SIGNED_UP, registeredAt: new Date() };
    // Only one sign-up takes a share, so two friends joining at once make two referrals.
    const took = share
      ? await prisma.referral.updateMany({ where: { id: share.id, status: 'sent' }, data: signedUp })
      : { count: 0 };
    if (took.count === 0) {
      await prisma.referral.create({ data: { referrerId, ...signedUp } });
    }
    // Verified already (an admin got there before the code was added): earn the points now.
    await creditVerifiedReferrals([newUser.id]);
  } catch (err) {
    logger.error({ err }, 'recordReferralSignUp failed');
  }
}

/**
 * Credits the referrer of each member in [userIds] who is now verified (address proof or
 * profile approved, or marked verified by an admin): the points their city has at that moment,
 * kept on the referral. Only the call that moves a referral on credits it, so two approvals at
 * once credit once; un-verifying later keeps the points. Best-effort: never blocks verifying.
 */
export async function creditVerifiedReferrals(userIds: number[]): Promise<void> {
  if (userIds.length === 0) return;
  try {
    const waiting = await prisma.referral.findMany({
      where: { referredUserId: { in: userIds }, status: SIGNED_UP, referredUser: { isVerified: true } },
      select: { id: true, referrerId: true, referredUser: { select: { profile: { select: { name: true } } } } },
    });
    for (const r of waiting) {
      const points = await pointsPerReferralFor(r.referrerId);
      const credited = await prisma.referral.updateMany({
        where: { id: r.id, status: SIGNED_UP },
        data: { status: VERIFIED, pointsCredited: points, pointsCreditedAt: new Date() },
      });
      if (credited.count !== 1) continue;
      await bumpUserStats(r.referrerId, { referralPointsBalance: points });
      await emitNotification({
        userId: r.referrerId,
        type: 'referral',
        title: `You earned ${points} points`,
        body: `${r.referredUser?.profile?.name ?? 'A friend you referred'} joined with your code and is now verified.`,
        entityType: 'referral',
        entityId: r.id,
      });
    }
  } catch (err) {
    logger.error({ err }, 'creditVerifiedReferrals failed');
  }
}

// ── Admin: points per referral ───────────────────────────────

const settingView = (r: { pointsPerReferral: number; createdAt: Date; creator: { name: string } | null }) => ({
  points: r.pointsPerReferral,
  changedAt: r.createdAt,
  changedBy: r.creator?.name ?? null,
});

/** The default for all cities, and each active city's own points (null: it uses the default). */
export async function referralPointsSettings() {
  const [cities, rows] = await Promise.all([
    prisma.city.findMany({ where: { isActive: true }, orderBy: { name: 'asc' }, select: { id: true, name: true } }),
    prisma.cityReferralPoint.findMany({
      where: { isActive: true },
      orderBy: { id: 'desc' },
      include: { creator: { select: { name: true } } },
    }),
  ]);
  const latest = new Map<number | null, (typeof rows)[number]>();
  for (const r of rows) if (!latest.has(r.cityId)) latest.set(r.cityId, r);
  const fallback = latest.get(null);
  return {
    default: fallback
      ? settingView(fallback)
      : { points: DEFAULT_POINTS_PER_REFERRAL, changedAt: null, changedBy: null },
    cities: cities.map((c) => {
      const own = latest.get(c.id);
      const setting = own ? settingView(own) : { points: null, changedAt: null, changedBy: null };
      return { cityId: c.id, cityName: c.name, ...setting };
    }),
  };
}

/**
 * Sets the points for [cityId] (null: the default for all cities); [points] null puts a city
 * back on the default. The previous setting stays, switched off, as history. Returns the old
 * and new values for the audit log.
 */
export async function setReferralPoints(adminId: number, cityId: number | null, points: number | null) {
  if (cityId == null && points == null) throw ApiError.badRequest('Set the points for all cities');
  if (cityId != null && !(await prisma.city.findUnique({ where: { id: cityId }, select: { id: true } }))) {
    throw ApiError.notFound('City not found');
  }
  return prisma.$transaction(async (tx) => {
    const current = await tx.cityReferralPoint.findFirst({
      where: { cityId, isActive: true },
      orderBy: { id: 'desc' },
    });
    const from = current?.pointsPerReferral ?? null;
    if (from === points) return { cityId, from, to: points, changed: false };
    await tx.cityReferralPoint.updateMany({ where: { cityId, isActive: true }, data: { isActive: false } });
    if (points != null) {
      await tx.cityReferralPoint.create({ data: { cityId, pointsPerReferral: points, createdBy: adminId } });
    }
    return { cityId, from, to: points, changed: true };
  });
}
