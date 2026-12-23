import { Prisma } from '@prisma/client';
import { env } from '../../config/env.js';
import { prisma } from '../../lib/prisma.js';
import { logger } from '../../lib/logger.js';
import { emitNotification } from '../../lib/notify.js';
import { eventEndsAt } from '../../lib/eventTiming.js';
import { paymentGateway, type GatewayRouteProduct } from '../../lib/razorpay.js';
import { ApiError } from '../../utils/ApiError.js';
import { buildMeta, toPrismaPagination, type PaginationParams } from '../../utils/pagination.js';

/**
 * Payouts: each paid order, event or group fee belongs to someone (the provider, the host, the
 * group owner). LinkLocal records their share of every payment and, with Razorpay Route on
 * (PAYOUTS_MODE=route), transfers it to their linked account, held until the order is delivered
 * or the event is over. A refund also takes the payee's part back.
 */

const DAY = 24 * 3600 * 1000;
/** Holds when nothing else lifts them earlier: an order not marked delivered, a group fee. */
const ORDER_HOLD_DAYS = 7;
const GROUP_HOLD_DAYS = 3;
/** After an event ends, in case something went wrong on the day. */
const EVENT_HOLD_DAYS_AFTER_END = 1;
/** Razorpay transfers at least ₹1. */
const MIN_TRANSFER_PAISE = 100;

const rupees = (paise: number) => (paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const toPaise = (amount: Prisma.Decimal | number) => Math.round(Number(amount) * 100);
const later = (a: Date, b: Date) => (a > b ? a : b);

export const payoutsEnabled = () => env.PAYOUTS_MODE === 'route';

type Intent = Prisma.PaymentIntentGetPayload<object>;

// ── Who gets what ──────────────────────────────────────────────

/** The payee of a payment, LinkLocal's part of it, and when the payee's part is released. */
async function shareOf(intent: Intent): Promise<{ payeeUserId: number; feePaise: number; releaseAt: Date; label: string }> {
  const paidAt = intent.paidAt ?? new Date();
  const commission = (paise: number) => Math.round((paise * env.PAYOUT_COMMISSION_PERCENT) / 100);

  if (intent.purpose === 'order') {
    const order = await prisma.order.findUniqueOrThrow({
      where: { id: intent.entityId },
      select: { status: true, platformFee: true, spProfile: { select: { userId: true } } },
    });
    // The order's platform fee is LinkLocal's; it comes out of the first payment (the advance).
    const earlier = await prisma.payoutTransfer.findMany({
      where: { intent: { purpose: 'order', entityId: intent.entityId }, intentId: { not: intent.id } },
      select: { feePaise: true },
    });
    const feeTaken = earlier.reduce((sum, t) => sum + t.feePaise, 0);
    const platformPart = Math.min(Math.max(toPaise(order.platformFee) - feeTaken, 0), intent.amountPaise);
    const delivered = order.status === 'delivered' || order.status === 'completed';
    return {
      payeeUserId: order.spProfile.userId,
      feePaise: platformPart + commission(intent.amountPaise - platformPart),
      releaseAt: delivered ? new Date() : new Date(paidAt.getTime() + ORDER_HOLD_DAYS * DAY),
      label: `Order #${intent.entityId}`,
    };
  }
  if (intent.purpose === 'event') {
    const event = await prisma.event.findUniqueOrThrow({
      where: { id: intent.entityId },
      select: { creatorId: true, title: true, date: true, startTime: true, durationMinutes: true },
    });
    const ends = eventEndsAt(event.date, event.startTime, event.durationMinutes);
    return {
      payeeUserId: event.creatorId,
      feePaise: commission(intent.amountPaise),
      releaseAt: later(new Date(ends.getTime() + EVENT_HOLD_DAYS_AFTER_END * DAY), new Date()),
      label: event.title,
    };
  }
  const group = await prisma.interestGroup.findUniqueOrThrow({
    where: { id: intent.entityId },
    select: { creatorId: true, title: true },
  });
  return {
    payeeUserId: group.creatorId,
    feePaise: commission(intent.amountPaise),
    releaseAt: new Date(paidAt.getTime() + GROUP_HOLD_DAYS * DAY),
    label: group.title,
  };
}

/**
 * Records the payee's share of a payment that was just recorded, and sends it if their payout
 * account is ready. Never throws: a payout problem must not undo the buyer's payment.
 */
export async function onPaymentRecorded(intentId: number): Promise<void> {
  try {
    const intent = await prisma.paymentIntent.findUniqueOrThrow({ where: { id: intentId } });
    if (intent.gateway === 'free' || intent.amountPaise <= 0 || intent.status !== 'paid') return;
    const share = await shareOf(intent);
    const amountPaise = intent.amountPaise - share.feePaise;
    const tooSmall = amountPaise < MIN_TRANSFER_PAISE;
    const row = await prisma.payoutTransfer.upsert({
      where: { intentId },
      create: {
        intentId,
        payeeUserId: share.payeeUserId,
        grossPaise: intent.amountPaise,
        feePaise: share.feePaise,
        amountPaise: Math.max(amountPaise, 0),
        releaseAt: share.releaseAt,
        ...(tooSmall ? { status: 'cancelled', lastError: 'Less than ₹1 to pass on' } : {}),
      },
      update: {},
    });
    if (!tooSmall) await sendTransfer(row.id);
  } catch (err) {
    logger.error({ err, intentId }, 'recording a payout failed');
  }
}

// ── Moving the money ───────────────────────────────────────────

const unix = (d: Date) => Math.floor(d.getTime() / 1000);

/**
 * Creates the Route transfer for a recorded share once the payee's account is active. Claims the
 * row first (→ "sending") so the webhook, reconciliation and an admin retry can't send it twice.
 */
async function sendTransfer(transferId: number): Promise<void> {
  if (!payoutsEnabled()) return;
  // A failed Route transfer moved nothing, so a retry replaces it with a new one.
  const claimed = await prisma.payoutTransfer.updateMany({
    where: { id: transferId, status: { in: ['awaiting_account', 'failed'] } },
    data: { status: 'sending', gatewayTransferId: null },
  });
  if (claimed.count === 0) return;
  const row = await prisma.payoutTransfer.findUniqueOrThrow({ where: { id: transferId }, include: { intent: true } });
  const account = await prisma.payoutAccount.findUnique({ where: { userId: row.payeeUserId } });
  if (!account?.gatewayAccountId || account.status !== 'activated') {
    await prisma.payoutTransfer.update({ where: { id: row.id }, data: { status: 'awaiting_account' } });
    return;
  }
  // Razorpay takes no new transfers from a payment once a refund on it has started.
  if (row.intent.status !== 'paid' || !row.intent.gatewayPaymentId) {
    await prisma.payoutTransfer.update({
      where: { id: row.id },
      data: { status: 'cancelled', lastError: 'The payment was refunded before the payee’s account was ready' },
    });
    return;
  }
  const holdUntil = row.releaseAt.getTime() > Date.now() + 60_000 ? unix(row.releaseAt) : null;
  try {
    const t = await paymentGateway().createTransfer(row.intent.gatewayPaymentId, {
      account: account.gatewayAccountId,
      amountPaise: row.amountPaise,
      onHoldUntil: holdUntil,
      notes: { purpose: row.intent.purpose, entity_id: String(row.intent.entityId), payout: String(row.id) },
    });
    const processed = t.status === 'processed';
    await prisma.payoutTransfer.update({
      where: { id: row.id },
      data: {
        status: processed ? 'processed' : 'created',
        gatewayTransferId: t.id,
        onHold: t.on_hold,
        releasedAt: t.on_hold ? null : new Date(),
        processedAt: processed ? new Date() : null,
        lastError: null,
      },
    });
  } catch (err) {
    logger.error({ err, payoutId: row.id }, 'route transfer failed');
    await prisma.payoutTransfer.update({
      where: { id: row.id },
      data: { status: 'failed', lastError: String(err instanceof Error ? err.message : err).slice(0, 300) },
    });
  }
}

/** Sends every share that was waiting for this payee's account. */
async function sendAwaiting(payeeUserId: number) {
  const rows = await prisma.payoutTransfer.findMany({
    where: { payeeUserId, status: 'awaiting_account' },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  for (const { id } of rows) await sendTransfer(id);
}

/** Lifts the hold on one transfer now. */
async function release(row: { id: number; gatewayTransferId: string | null; onHold: boolean; status: string }) {
  if (!row.gatewayTransferId) {
    // Not sent yet: it goes without a hold when it is.
    await prisma.payoutTransfer.update({ where: { id: row.id }, data: { releaseAt: new Date(), onHold: false } });
    return;
  }
  if (!row.onHold) return;
  await paymentGateway().releaseTransfer(row.gatewayTransferId);
  await prisma.payoutTransfer.update({ where: { id: row.id }, data: { onHold: false, releasedAt: new Date() } });
}

/** The order reached the buyer: release the provider's held shares. Never throws. */
export async function releaseEntityPayouts(purpose: 'order' | 'event' | 'group', entityId: number) {
  let rows: Prisma.PayoutTransferGetPayload<object>[];
  try {
    rows = await prisma.payoutTransfer.findMany({
      where: { intent: { purpose, entityId }, status: { in: ['awaiting_account', 'sending', 'failed', 'created', 'processed'] } },
    });
  } catch (err) {
    logger.error({ err, purpose, entityId }, 'looking up payouts to release failed');
    return;
  }
  for (const row of rows) {
    try {
      await release(row);
    } catch (err) {
      logger.error({ err, payoutId: row.id }, 'releasing a payout failed');
      await prisma.payoutTransfer.update({
        where: { id: row.id },
        data: { lastError: `Couldn't release the hold: ${String(err instanceof Error ? err.message : err).slice(0, 250)}` },
      });
    }
  }
}

/**
 * When part or all of a payment is refunded, takes the payee's matching part back from their
 * linked account (in proportion; everything left on a full refund). Called once Razorpay has
 * accepted the refund. Never throws: if it can't (e.g. already settled to their bank), the row
 * says what's owed.
 */
export async function reverseForRefund(intent: Intent, refundPaise: number): Promise<void> {
  const row = await prisma.payoutTransfer.findUnique({ where: { intentId: intent.id } });
  if (!row || row.status === 'reversed') return;
  const refundedAfter = intent.refundedPaise + refundPaise;
  const fullRefund = refundedAfter >= intent.amountPaise;
  if (!row.gatewayTransferId) {
    // Never sent: nothing to take back, and Razorpay won't transfer from it after a refund, so
    // whatever is still the payee's has to be settled by hand.
    const owed = row.amountPaise - Math.round((refundedAfter * row.amountPaise) / row.grossPaise);
    await prisma.payoutTransfer.update({
      where: { id: row.id },
      data: { status: 'cancelled', lastError: fullRefund || owed <= 0 ? null : `Partly refunded before it was sent: settle ₹${rupees(owed)} by hand` },
    });
    return;
  }
  if (row.status === 'cancelled') return;
  const remaining = row.amountPaise - row.reversedPaise;
  const amount = fullRefund ? remaining : Math.min(remaining, Math.round((refundPaise * row.amountPaise) / row.grossPaise));
  if (amount <= 0) return;
  try {
    await paymentGateway().reverseTransfer(row.gatewayTransferId, amount);
    const reversed = row.reversedPaise + amount;
    await prisma.payoutTransfer.update({
      where: { id: row.id },
      data: { reversedPaise: reversed, status: reversed >= row.amountPaise ? 'reversed' : 'partially_reversed', lastError: null },
    });
  } catch (err) {
    logger.error({ err, payoutId: row.id }, 'reversing a payout failed');
    await prisma.payoutTransfer.update({
      where: { id: row.id },
      data: {
        lastError: `Couldn't take back ₹${rupees(amount)} from the payee: ${String(err instanceof Error ? err.message : err).slice(0, 200)}`,
      },
    });
  }
}

// ── Payee's payout account ─────────────────────────────────────

const PAN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const IFSC = /^[A-Z]{4}0[A-Z0-9]{6}$/;

export interface PayoutAccountInput {
  legalName: string;
  businessType: 'individual' | 'proprietorship';
  pan: string;
  accountNumber: string;
  ifsc: string;
  beneficiaryName?: string;
}

function checkBank(input: { accountNumber: string; ifsc: string }) {
  if (!/^\d{9,18}$/.test(input.accountNumber)) throw ApiError.badRequest('Enter a valid bank account number', { accountNumber: ['9 to 18 digits'] });
  if (!IFSC.test(input.ifsc)) throw ApiError.badRequest('Enter a valid IFSC code', { ifsc: ['Like HDFC0001234'] });
}

/** Saves what Razorpay says about a linked account, and tells the payee when it changes. */
async function applyRouteProduct(userId: number, p: GatewayRouteProduct) {
  const before = await prisma.payoutAccount.findUnique({ where: { userId }, select: { status: true } });
  const activated = p.activationStatus === 'activated';
  await prisma.payoutAccount.update({
    where: { userId },
    data: {
      status: p.activationStatus,
      requirements: p.requirements.length ? (p.requirements as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
      lastError: null,
      ...(activated && before?.status !== 'activated' ? { activatedAt: new Date() } : {}),
    },
  });
  if (before?.status !== p.activationStatus) {
    if (activated) {
      await emitNotification({
        userId,
        title: 'Payouts are on',
        body: 'Your bank account is verified. Payments you receive now reach it automatically.',
        type: 'payment',
        entityType: 'payout',
        entityId: userId,
      });
    } else if (p.activationStatus === 'needs_clarification') {
      await emitNotification({
        userId,
        title: 'Payout details needed',
        body: 'Razorpay needs a correction to your payout details. Open Payouts in your profile.',
        type: 'payment',
        entityType: 'payout',
        entityId: userId,
      });
    }
  }
  if (activated) await sendAwaiting(userId);
}

/** Adds the payee's bank account (creates their Razorpay linked account). */
export async function setupPayoutAccount(userId: number, input: PayoutAccountInput) {
  if (!payoutsEnabled()) throw new ApiError(409, 'Payouts are not open yet.');
  const pan = input.pan.toUpperCase();
  const ifsc = input.ifsc.toUpperCase();
  if (!PAN.test(pan)) throw ApiError.badRequest('Enter a valid PAN', { pan: ['Like ABCPE1234F'] });
  if (input.businessType === 'individual' && pan[3] !== 'P') {
    throw ApiError.badRequest("This isn't a personal PAN", { pan: ["A personal PAN has P as its 4th letter. Choose 'Business' for a business PAN."] });
  }
  checkBank({ accountNumber: input.accountNumber, ifsc });

  const existing = await prisma.payoutAccount.findUnique({ where: { userId } });
  if (existing?.gatewayAccountId) throw ApiError.conflict('Your payout account is already set up. Change the bank account instead.');

  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { email: true, mobile: true, profile: { select: { name: true } } },
  });
  const beneficiaryName = input.beneficiaryName?.trim() || input.legalName;
  const product = await paymentGateway().createLinkedAccount({
    referenceId: `ll_u${userId}_${Date.now().toString(36)}`,
    legalName: input.legalName,
    displayName: user.profile?.name ?? input.legalName,
    businessType: input.businessType,
    pan,
    email: user.email ?? undefined,
    phone: user.mobile ?? undefined,
    bank: { accountNumber: input.accountNumber, ifsc, beneficiaryName },
    notes: { userId: String(userId) },
  });
  const data = {
    gatewayAccountId: product.accountId,
    productConfigId: product.productId,
    status: 'requested',
    legalName: input.legalName,
    businessType: input.businessType,
    panLast4: pan.slice(-4),
    bankAccountLast4: input.accountNumber.slice(-4),
    ifsc,
    beneficiaryName,
  };
  await prisma.payoutAccount.upsert({ where: { userId }, create: { userId, ...data }, update: data });
  await applyRouteProduct(userId, product);
  return payoutOverview(userId);
}

/** Changes the bank account payouts settle to (also how a payee answers "needs clarification"). */
export async function updatePayoutBank(userId: number, input: { accountNumber: string; ifsc: string; beneficiaryName?: string }) {
  if (!payoutsEnabled()) throw new ApiError(409, 'Payouts are not open yet.');
  const account = await prisma.payoutAccount.findUnique({ where: { userId } });
  if (!account?.gatewayAccountId || !account.productConfigId) throw ApiError.notFound('Add your payout account first');
  const ifsc = input.ifsc.toUpperCase();
  checkBank({ accountNumber: input.accountNumber, ifsc });
  const beneficiaryName = input.beneficiaryName?.trim() || account.beneficiaryName;
  const product = await paymentGateway().updateSettlementAccount(account.gatewayAccountId, account.productConfigId, {
    accountNumber: input.accountNumber,
    ifsc,
    beneficiaryName,
  });
  await prisma.payoutAccount.update({
    where: { userId },
    data: { bankAccountLast4: input.accountNumber.slice(-4), ifsc, beneficiaryName },
  });
  await applyRouteProduct(userId, product);
  return payoutOverview(userId);
}

function accountView(a: Prisma.PayoutAccountGetPayload<object>) {
  return {
    status: a.status,
    legalName: a.legalName,
    businessType: a.businessType,
    panLast4: a.panLast4,
    bankAccountLast4: a.bankAccountLast4,
    ifsc: a.ifsc,
    beneficiaryName: a.beneficiaryName,
    requirements: (a.requirements as { field: string; reason: string; description?: string }[] | null) ?? [],
    activatedAt: a.activatedAt,
  };
}

/** Labels ("Order #12", "Booking #13", an event's or group's title) for a page of payouts. */
async function labelsFor(intents: { purpose: string; entityId: number }[]) {
  const ids = (purpose: string) => [...new Set(intents.filter((i) => i.purpose === purpose).map((i) => i.entityId))];
  const [orders, events, groups] = await Promise.all([
    prisma.order.findMany({ where: { id: { in: ids('order') } }, select: { id: true, orderKind: true } }),
    prisma.event.findMany({ where: { id: { in: ids('event') } }, select: { id: true, title: true } }),
    prisma.interestGroup.findMany({ where: { id: { in: ids('group') } }, select: { id: true, title: true } }),
  ]);
  const titles = new Map<string, string>([
    ...orders.map((o) => [`order:${o.id}`, `${o.orderKind === 'booking' ? 'Booking' : 'Order'} #${o.id}`] as const),
    ...events.map((e) => [`event:${e.id}`, e.title] as const),
    ...groups.map((g) => [`group:${g.id}`, g.title] as const),
  ]);
  return (purpose: string, entityId: number) => titles.get(`${purpose}:${entityId}`) ?? `${purpose} #${entityId}`;
}

/** The payee's own view: their account, what's on its way, and recent payouts. */
export async function payoutOverview(userId: number) {
  const [account, rows, sums] = await Promise.all([
    prisma.payoutAccount.findUnique({ where: { userId } }),
    prisma.payoutTransfer.findMany({
      where: { payeeUserId: userId },
      include: { intent: { select: { purpose: true, entityId: true, paidAt: true } } },
      orderBy: { id: 'desc' },
      take: 30,
    }),
    prisma.payoutTransfer.groupBy({
      by: ['status', 'onHold'],
      where: { payeeUserId: userId },
      _sum: { amountPaise: true, reversedPaise: true },
    }),
  ]);
  const total = (match: (s: { status: string; onHold: boolean }) => boolean) =>
    sums.filter(match).reduce((sum, s) => sum + (s._sum.amountPaise ?? 0) - (s._sum.reversedPaise ?? 0), 0);
  const label = await labelsFor(rows.map((r) => r.intent));
  return {
    enabled: payoutsEnabled(),
    commissionPercent: env.PAYOUT_COMMISSION_PERCENT,
    account: account ? accountView(account) : null,
    totals: {
      awaitingAccountPaise: total((s) => ['awaiting_account', 'sending', 'failed'].includes(s.status)),
      onHoldPaise: total((s) => ['created', 'processed'].includes(s.status) && s.onHold),
      releasedPaise: total((s) => ['created', 'processed', 'partially_reversed'].includes(s.status) && !s.onHold),
    },
    payouts: rows.map((r) => ({
      id: r.id,
      label: label(r.intent.purpose, r.intent.entityId),
      purpose: r.intent.purpose,
      entityId: r.intent.entityId,
      paidAt: r.intent.paidAt,
      grossPaise: r.grossPaise,
      feePaise: r.feePaise,
      amountPaise: r.amountPaise,
      reversedPaise: r.reversedPaise,
      status: r.status,
      onHold: r.onHold,
      releaseAt: r.releaseAt,
    })),
  };
}

// ── Razorpay webhooks ──────────────────────────────────────────

export async function onTransferWebhook(event: string, t: { id: string; status?: string; error?: { description?: string | null } | null }) {
  const data =
    event === 'transfer.processed'
      ? { status: 'processed', processedAt: new Date(), lastError: null }
      : { status: 'failed', lastError: (t.error?.description ?? 'Transfer failed').slice(0, 300) };
  // A reversal may already have moved it on; don't step back from there.
  await prisma.payoutTransfer.updateMany({
    where: { gatewayTransferId: t.id, status: { in: ['created', 'processed', 'sending'] } },
    data,
  });
}

export async function onRouteProductWebhook(product: {
  id: string;
  merchant_id?: string;
  activation_status: string;
  requirements?: { field_reference?: string; reason_code?: string; description?: string }[];
}, requirements?: { field_reference?: string; reason_code?: string; description?: string }[]) {
  const account = await prisma.payoutAccount.findFirst({
    where: { OR: [{ productConfigId: product.id }, ...(product.merchant_id ? [{ gatewayAccountId: product.merchant_id }] : [])] },
  });
  if (!account) {
    logger.warn({ productId: product.id }, 'route webhook for an unknown linked account');
    return;
  }
  await applyRouteProduct(account.userId, {
    accountId: account.gatewayAccountId ?? '',
    productId: product.id,
    activationStatus: product.activation_status,
    requirements: (requirements ?? product.requirements ?? []).map((r) => ({
      field: r.field_reference ?? '',
      reason: r.reason_code ?? '',
      description: r.description,
    })),
  });
}

// ── Reconciliation ─────────────────────────────────────────────

/** Catches up on what the webhooks may have missed. Runs with the payments reconciliation. */
export async function reconcilePayouts(now = new Date()) {
  if (!payoutsEnabled()) return { accounts: 0, sent: 0 };
  // Accounts still in review: ask Razorpay (hourly at most per account).
  const pending = await prisma.payoutAccount.findMany({
    where: {
      status: { in: ['requested', 'under_review', 'needs_clarification'] },
      gatewayAccountId: { not: null },
      updatedAt: { lt: new Date(now.getTime() - 3600 * 1000) },
    },
    take: 20,
  });
  for (const a of pending) {
    try {
      await applyRouteProduct(a.userId, await paymentGateway().fetchRouteProduct(a.gatewayAccountId!, a.productConfigId!));
    } catch (err) {
      logger.error({ err, payoutAccountId: a.id }, 'refreshing a linked account failed');
      await prisma.payoutAccount.update({ where: { id: a.id }, data: { updatedAt: now } });
    }
  }
  // A crash between claiming and recording a transfer: an admin checks the dashboard, then retries.
  await prisma.payoutTransfer.updateMany({
    where: { status: 'sending', updatedAt: { lt: new Date(now.getTime() - 10 * 60 * 1000) } },
    data: { status: 'failed', lastError: 'Interrupted while sending: check Razorpay for a transfer before retrying' },
  });
  // Shares whose payee has since been activated (a missed webhook).
  const waiting = await prisma.payoutTransfer.findMany({
    where: { status: 'awaiting_account', payee: { payoutAccount: { status: 'activated' } } },
    select: { id: true },
    take: 100,
  });
  for (const { id } of waiting) await sendTransfer(id);
  // Razorpay lifts holds on its own at on_hold_until; keep our copy in step.
  await prisma.$executeRaw`UPDATE payout_transfers SET on_hold = false, released_at = release_at, updated_at = now()
    WHERE on_hold = true AND gateway_transfer_id IS NOT NULL AND release_at < ${now}`;
  return { accounts: pending.length, sent: waiting.length };
}

// ── Admin ──────────────────────────────────────────────────────

export async function adminListPayouts(params: PaginationParams & { status?: string; q?: string; payeeUserId?: number }) {
  const where: Prisma.PayoutTransferWhereInput = {
    ...(params.status ? { status: params.status } : {}),
    ...(params.payeeUserId ? { payeeUserId: params.payeeUserId } : {}),
    ...(params.q
      ? {
          OR: [
            { gatewayTransferId: params.q },
            { payee: { mobile: { contains: params.q } } },
            { payee: { profile: { name: { contains: params.q, mode: 'insensitive' } } } },
          ],
        }
      : {}),
  };
  const [items, total, sums] = await Promise.all([
    prisma.payoutTransfer.findMany({
      where,
      include: {
        intent: { select: { id: true, purpose: true, entityId: true, gatewayPaymentId: true, status: true, paidAt: true } },
        payee: { select: { id: true, mobile: true, profile: { select: { name: true } }, payoutAccount: { select: { status: true } } } },
      },
      orderBy: { id: 'desc' },
      ...toPrismaPagination(params),
    }),
    prisma.payoutTransfer.count({ where }),
    prisma.payoutTransfer.groupBy({ by: ['status'], _sum: { amountPaise: true, feePaise: true, reversedPaise: true }, _count: true }),
  ]);
  const label = await labelsFor(items.map((i) => i.intent));
  return {
    items: items.map((i) => ({ ...i, label: label(i.intent.purpose, i.intent.entityId) })),
    meta: buildMeta(params.page, params.pageSize, total),
    totals: sums.map((s) => ({
      status: s.status,
      count: s._count,
      amountPaise: s._sum.amountPaise ?? 0,
      feePaise: s._sum.feePaise ?? 0,
      reversedPaise: s._sum.reversedPaise ?? 0,
    })),
  };
}

export async function adminListPayoutAccounts(params: PaginationParams & { status?: string; q?: string }) {
  const where: Prisma.PayoutAccountWhereInput = {
    ...(params.status ? { status: params.status } : {}),
    ...(params.q
      ? {
          OR: [
            { gatewayAccountId: params.q },
            { legalName: { contains: params.q, mode: 'insensitive' } },
            { user: { mobile: { contains: params.q } } },
          ],
        }
      : {}),
  };
  const [items, total] = await Promise.all([
    prisma.payoutAccount.findMany({
      where,
      include: { user: { select: { id: true, mobile: true, profile: { select: { name: true } } } } },
      orderBy: { id: 'desc' },
      ...toPrismaPagination(params),
    }),
    prisma.payoutAccount.count({ where }),
  ]);
  return { items, meta: buildMeta(params.page, params.pageSize, total) };
}

export async function adminReleasePayout(id: number) {
  const row = await prisma.payoutTransfer.findUnique({ where: { id } });
  if (!row) throw ApiError.notFound('Payout not found');
  if (!['awaiting_account', 'failed', 'created', 'processed'].includes(row.status)) {
    throw ApiError.badRequest(`A ${row.status.replace('_', ' ')} payout can't be released`);
  }
  await release(row);
  return prisma.payoutTransfer.findUniqueOrThrow({ where: { id } });
}

export async function adminRetryPayout(id: number) {
  if (!payoutsEnabled()) throw new ApiError(409, 'Payouts are off (PAYOUTS_MODE).');
  const row = await prisma.payoutTransfer.findUnique({ where: { id } });
  if (!row) throw ApiError.notFound('Payout not found');
  if (!['failed', 'awaiting_account'].includes(row.status)) {
    throw ApiError.badRequest('Only a failed or waiting payout can be retried');
  }
  await sendTransfer(id);
  return prisma.payoutTransfer.findUniqueOrThrow({ where: { id } });
}

export async function adminRefreshPayoutAccount(id: number) {
  const a = await prisma.payoutAccount.findUnique({ where: { id } });
  if (!a?.gatewayAccountId || !a.productConfigId) throw ApiError.notFound('Payout account not found');
  await applyRouteProduct(a.userId, await paymentGateway().fetchRouteProduct(a.gatewayAccountId, a.productConfigId));
  return prisma.payoutAccount.findUniqueOrThrow({ where: { id } });
}
