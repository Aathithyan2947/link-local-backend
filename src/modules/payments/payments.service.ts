import { randomBytes } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { logger } from '../../lib/logger.js';
import { emitNotification } from '../../lib/notify.js';
import { ADDRESS_PROOF_REQUIRED, hasSubmittedAddressProof } from '../../lib/addressProof.js';
import { mockCapture, paymentGateway, paymentSignatureValid, type GatewayPayment } from '../../lib/razorpay.js';
import { ApiError } from '../../utils/ApiError.js';
import { buildMeta, toPrismaPagination, type PaginationParams } from '../../utils/pagination.js';
import * as orders from '../orders/orders.service.js';
import * as discovery from '../discovery/discovery.service.js';
import * as payouts from '../payouts/payouts.service.js';

export type PaymentPurpose = 'order' | 'event' | 'group';

const toPaise = (rupees: number) => Math.round(rupees * 100);
const rupees = (paise: number) => (paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
/** Razorpay takes at least ₹1. */
const MIN_PAISE = 100;
/** A started payment is reused for the same thing for this long, so retries don't pile up orders. */
const REUSE_MS = 30 * 60 * 1000;

// ── Starting a payment ─────────────────────────────────────────

async function quote(purpose: PaymentPurpose, entityId: number, userId: number, couponCode?: string) {
  if (purpose === 'order') return { ...(await orders.orderPaymentQuote(entityId, userId)), couponId: null, discount: 0 };
  // Joining a paid event or group needs an address proof, as for free ones.
  if (!(await hasSubmittedAddressProof(userId))) {
    throw new ApiError(403, `Upload your address proof to join ${purpose === 'event' ? 'an event' : 'a group'}.`, undefined, ADDRESS_PROOF_REQUIRED);
  }
  return purpose === 'event'
    ? discovery.eventPaymentQuote(entityId, userId, couponCode)
    : discovery.groupPaymentQuote(entityId, userId, couponCode);
}

/** What the app needs to open checkout, or to show a payment's state. */
async function intentView(intent: Prisma.PaymentIntentGetPayload<object>, title?: string) {
  const gateway = paymentGateway();
  const user = await prisma.user.findUnique({
    where: { id: intent.userId },
    select: { email: true, mobile: true, profile: { select: { name: true } } },
  });
  return {
    id: intent.id,
    purpose: intent.purpose,
    entityId: intent.entityId,
    status: intent.status,
    amountPaise: intent.amountPaise,
    currency: intent.currency,
    refundedPaise: intent.refundedPaise,
    failureReason: intent.failureReason,
    checkout:
      intent.status === 'created' || intent.status === 'failed'
        ? {
            gateway: gateway.name,
            keyId: gateway.keyId,
            orderId: intent.gatewayOrderId,
            name: 'LinkLocal',
            description: title,
            prefill: { name: user?.profile?.name ?? undefined, email: user?.email ?? undefined, contact: user?.mobile ?? undefined },
          }
        : null,
  };
}

/**
 * Starts paying for an order (its next payment), a paid event or a paid group. The server works
 * out the amount; the app opens checkout with what this returns. Nothing is recorded on the
 * order/event/group until the gateway confirms the payment (verify or webhook).
 */
export async function createIntent(userId: number, input: { purpose: PaymentPurpose; entityId: number; couponCode?: string }) {
  const q = await quote(input.purpose, input.entityId, userId, input.couponCode);
  const amountPaise = toPaise(q.amount);

  // Fully covered by a coupon: nothing to collect, record it straight away.
  if (amountPaise === 0) {
    const intent = await prisma.paymentIntent.create({
      data: {
        userId,
        purpose: input.purpose,
        entityId: input.entityId,
        amountPaise: 0,
        couponId: q.couponId,
        discountApplied: q.discount,
        gateway: 'free',
        gatewayOrderId: `free_${randomBytes(8).toString('hex')}`,
      },
    });
    await fulfil(intent.id, { id: `free_${intent.id}`, order_id: intent.gatewayOrderId, amount: 0, currency: 'INR', status: 'captured', method: 'free' });
    return intentView(await prisma.paymentIntent.findUniqueOrThrow({ where: { id: intent.id } }), q.title);
  }
  if (amountPaise < MIN_PAISE) throw ApiError.badRequest('Payments must be at least ₹1');

  const gateway = paymentGateway();
  const reusable = await prisma.paymentIntent.findFirst({
    where: {
      userId,
      purpose: input.purpose,
      entityId: input.entityId,
      amountPaise,
      couponId: q.couponId,
      gateway: gateway.name,
      status: { in: ['created', 'failed'] },
      createdAt: { gt: new Date(Date.now() - REUSE_MS) },
    },
    orderBy: { id: 'desc' },
  });
  if (reusable) return intentView(reusable, q.title);

  const order = await gateway.createOrder({
    amountPaise,
    receipt: `ll_${input.purpose}_${input.entityId}_${Date.now().toString(36)}`,
    notes: { purpose: input.purpose, entityId: String(input.entityId), userId: String(userId) },
  });
  const intent = await prisma.paymentIntent.create({
    data: {
      userId,
      purpose: input.purpose,
      entityId: input.entityId,
      amountPaise,
      couponId: q.couponId,
      discountApplied: q.discount,
      gateway: gateway.name,
      gatewayOrderId: order.id,
    },
  });
  return intentView(intent, q.title);
}

export async function getIntent(userId: number, intentId: number) {
  const intent = await prisma.paymentIntent.findUnique({ where: { id: intentId } });
  if (!intent || intent.userId !== userId) throw ApiError.notFound("We couldn't find this payment");
  return intentView(intent);
}

/**
 * The app's checkout succeeded: check Razorpay's signature, ask Razorpay for the payment, and
 * record it if captured. A payment Razorpay hasn't captured yet stays pending; the webhook or the
 * reconciliation finishes it.
 */
export async function verifyIntent(
  userId: number,
  intentId: number,
  input: { gatewayOrderId: string; gatewayPaymentId: string; signature?: string },
) {
  const intent = await prisma.paymentIntent.findUnique({ where: { id: intentId } });
  if (!intent || intent.userId !== userId) throw ApiError.notFound("We couldn't find this payment");
  if (intent.gatewayOrderId !== input.gatewayOrderId) throw ApiError.badRequest("This payment doesn't match what you're paying for. Please start again.");

  const gateway = paymentGateway();
  let payment: GatewayPayment;
  if (gateway.name === 'mock') {
    payment = mockCapture(intent.gatewayOrderId);
  } else {
    if (!input.signature || !paymentSignatureValid(input.gatewayOrderId, input.gatewayPaymentId, input.signature)) {
      throw ApiError.badRequest("We couldn't confirm this payment. Check your payments before you pay again.");
    }
    payment = await gateway.fetchPayment(input.gatewayPaymentId);
    if (payment.order_id !== intent.gatewayOrderId) throw ApiError.badRequest("We couldn't confirm this payment. Check your payments before you pay again.");
  }
  if (payment.status === 'captured') await fulfil(intent.id, payment);
  else if (payment.status === 'failed') await markFailed(intent.gatewayOrderId, payment.error_description ?? 'Payment failed');
  return intentView(await prisma.paymentIntent.findUniqueOrThrow({ where: { id: intent.id } }));
}

// ── Recording a captured payment (exactly once) ────────────────

function methodOf(p: GatewayPayment): { paymentMethod?: string; paymentSubMethod?: string } {
  const method = p.method === 'netbanking' ? 'net_banking' : p.method;
  const sub = p.card?.network ?? p.wallet ?? p.bank ?? undefined;
  return { paymentMethod: method, paymentSubMethod: sub ?? undefined };
}

/**
 * Applies a captured payment to its order/event/group. Safe to call any number of times, from
 * verify, the webhook or reconciliation: only the call that claims the intent records it. If the
 * payment can't be applied any more (the event filled up or ended, the order was cancelled, the
 * amount due changed, the amount doesn't match), the payment is refunded in full.
 */
export async function fulfil(intentId: number, payment: GatewayPayment): Promise<void> {
  const claimed = await prisma.paymentIntent.updateMany({
    where: { id: intentId, status: { in: ['created', 'failed', 'expired'] } },
    data: { status: 'processing', gatewayPaymentId: payment.id, method: payment.method ?? null },
  });
  const intent = await prisma.paymentIntent.findUniqueOrThrow({ where: { id: intentId } });

  if (claimed.count === 0) {
    // Already recorded (or being recorded) by another path. A second, different payment for the
    // same checkout means the person paid twice: give the second one back.
    if (intent.gatewayPaymentId && intent.gatewayPaymentId !== payment.id && payment.amount > 0) {
      await refundGatewayPayment(intent.id, payment, 'A second payment for the same checkout');
    }
    return;
  }

  const fail = async (reason: string) => {
    await prisma.paymentIntent.update({ where: { id: intentId }, data: { status: 'paid', paidAt: new Date(), failureReason: `Not applied: ${reason}` } });
    if (payment.amount > 0) await refundIntent(intentId, { reason: `Payment couldn't be applied: ${reason}`, initiatedBy: 'system' });
  };

  if (payment.amount !== intent.amountPaise || payment.currency !== intent.currency) {
    // Give back exactly what was paid, whatever it was.
    logger.error({ intentId, paymentId: payment.id, paid: payment.amount, expected: intent.amountPaise }, 'payment amount mismatch');
    await prisma.paymentIntent.update({
      where: { id: intentId },
      data: {
        status: 'refunded',
        paidAt: new Date(),
        refundedPaise: payment.amount,
        failureReason: 'Not applied: the amount paid did not match',
      },
    });
    if (payment.amount > 0) await refundGatewayPayment(intentId, payment, 'The amount paid did not match');
    return;
  }

  const cleared = {
    amount: intent.amountPaise / 100,
    expectedAmount: intent.amountPaise / 100,
    couponId: intent.couponId,
    discount: Number(intent.discountApplied),
    transactionRef: payment.id,
    paidAt: new Date(),
    ...methodOf(payment),
  };
  try {
    const record =
      intent.purpose === 'order'
        ? await orders.recordOrderPayment(intent.entityId, intent.userId, cleared)
        : intent.purpose === 'event'
          ? await discovery.recordEventPayment(intent.entityId, intent.userId, cleared)
          : await discovery.recordGroupPayment(intent.entityId, intent.userId, cleared);
    await prisma.paymentIntent.update({
      where: { id: intentId },
      data: { status: 'paid', recordId: record.id, paidAt: cleared.paidAt, failureReason: null },
    });
  } catch (err) {
    if (err instanceof ApiError && err.statusCode < 500) {
      await fail(err.message);
      return;
    }
    // Something unexpected: leave it for the next attempt (webhook retry or reconciliation).
    await prisma.paymentIntent.update({ where: { id: intentId }, data: { status: 'created' } });
    throw err;
  }
  // The payee's share: recorded, and sent to their account when it's ready. Never throws.
  await payouts.onPaymentRecorded(intentId);
}

async function markFailed(gatewayOrderId: string, reason: string) {
  await prisma.paymentIntent.updateMany({
    where: { gatewayOrderId, status: 'created' },
    data: { status: 'failed', failureReason: reason.slice(0, 300) },
  });
}

// ── Refunds ────────────────────────────────────────────────────

const RECORD_UPDATERS: Record<PaymentPurpose, (id: number) => Promise<unknown>> = {
  order: (id) => prisma.orderPayment.update({ where: { id }, data: { paymentStatus: 'refunded' } }),
  event: (id) => prisma.eventPayment.update({ where: { id }, data: { paymentStatus: 'refunded' } }),
  group: (id) => prisma.interestGroupPayment.update({ where: { id }, data: { paymentStatus: 'refunded' } }),
};

/** Refunds (part of) a paid intent through the gateway; the whole remainder by default. */
export async function refundIntent(
  intentId: number,
  opts: { amountPaise?: number; reason: string; initiatedBy: 'system' | 'admin'; adminId?: number },
) {
  const gateway = paymentGateway();
  const result = await prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM payment_intents WHERE id = ${intentId} FOR UPDATE`;
      const intent = await tx.paymentIntent.findUniqueOrThrow({ where: { id: intentId } });
      if (!['paid', 'partially_refunded'].includes(intent.status) || !intent.gatewayPaymentId) {
        throw ApiError.badRequest('Only a completed payment can be refunded');
      }
      const remaining = intent.amountPaise - intent.refundedPaise;
      const amount = opts.amountPaise ?? remaining;
      if (amount <= 0 || amount > remaining) throw ApiError.badRequest(`You can refund up to ₹${rupees(remaining)}`);

      const refund = await gateway.refund(intent.gatewayPaymentId, {
        amountPaise: amount,
        notes: { intent: String(intent.id), reason: opts.reason.slice(0, 250) },
      });
      const row = await tx.paymentRefund.create({
        data: {
          intentId,
          gatewayRefundId: refund.id,
          amountPaise: amount,
          status: refund.status === 'processed' ? 'processed' : refund.status === 'failed' ? 'failed' : 'pending',
          processedAt: refund.status === 'processed' ? new Date() : null,
          reason: opts.reason,
          initiatedBy: opts.initiatedBy,
          adminId: opts.adminId,
        },
      });
      // Once Razorpay has taken the refund, take the payee's matching part back (Route). Never
      // throws: if it can't, the payout row says what's owed.
      await payouts.reverseForRefund(intent, amount);
      const refunded = intent.refundedPaise + amount;
      const updated = await tx.paymentIntent.update({
        where: { id: intentId },
        data: { refundedPaise: refunded, status: refunded >= intent.amountPaise ? 'refunded' : 'partially_refunded' },
      });
      return { row, updated };
    },
    { timeout: 30_000 },
  );
  const { updated } = result;
  if (updated.status === 'refunded' && updated.recordId) await RECORD_UPDATERS[updated.purpose as PaymentPurpose](updated.recordId);
  await emitNotification({
    userId: updated.userId,
    title: 'Refund started',
    body: `₹${rupees(result.row.amountPaise)} is on its way back to you (${opts.reason}). Refunds take 5–7 working days.`,
    type: 'payment',
    entityType: updated.purpose,
    entityId: updated.entityId,
  });
  return result.row;
}

/** Gives back a payment that isn't the one recorded on its intent (paid twice). */
async function refundGatewayPayment(intentId: number, payment: GatewayPayment, reason: string) {
  const already = await prisma.paymentRefund.findFirst({ where: { intentId, reason: `${reason} (${payment.id})` } });
  if (already) return;
  const refund = await paymentGateway().refund(payment.id, { amountPaise: payment.amount, notes: { intent: String(intentId), reason } });
  await prisma.paymentRefund.create({
    data: {
      intentId,
      gatewayRefundId: refund.id,
      amountPaise: payment.amount,
      status: refund.status === 'processed' ? 'processed' : 'pending',
      reason: `${reason} (${payment.id})`,
      initiatedBy: 'system',
    },
  });
}

/**
 * Refunds every gateway payment on an order/event/group (e.g. the seller declined the order), or
 * only [userId]'s (e.g. a declined request to join a group). Never throws: a failure is logged and
 * the payment stays "paid" for an admin to refund by hand; false then.
 */
export async function refundEntityPayments(purpose: PaymentPurpose, entityId: number, reason: string, userId?: number): Promise<boolean> {
  let intents: { id: number }[];
  try {
    intents = await prisma.paymentIntent.findMany({
      where: { purpose, entityId, userId, status: { in: ['paid', 'partially_refunded'] }, gateway: { not: 'free' }, amountPaise: { gt: 0 } },
      select: { id: true },
    });
  } catch (err) {
    logger.error({ err, purpose, entityId }, 'looking up payments to refund failed');
    return false;
  }
  let all = true;
  for (const { id } of intents) {
    try {
      await refundIntent(id, { reason, initiatedBy: 'system' });
    } catch (err) {
      logger.error({ err, intentId: id, purpose, entityId }, 'automatic refund failed');
      all = false;
    }
  }
  return all;
}

// ── Webhooks ───────────────────────────────────────────────────

interface WebhookBody {
  event: string;
  created_at?: number;
  payload: {
    payment?: { entity: GatewayPayment };
    order?: { entity: { id: string } };
    refund?: { entity: { id: string; payment_id: string; amount: number; status: string } };
    transfer?: { entity: { id: string; status?: string; error?: { description?: string | null } | null } };
    merchant_product?: {
      entity: { id: string; merchant_id?: string; activation_status: string };
      data?: { requirements?: { field_reference?: string; reason_code?: string; description?: string }[] };
    };
  };
}

/** Handles one Razorpay webhook (already signature-checked). Each event is handled once. */
export async function handleWebhook(body: WebhookBody, eventIdHeader?: string) {
  const eventId =
    eventIdHeader ??
    `${body.event}:${body.payload.payment?.entity.id ?? body.payload.refund?.entity.id ?? body.payload.transfer?.entity.id ?? body.payload.merchant_product?.entity.id ?? ''}:${body.created_at ?? ''}`;
  const existing = await prisma.gatewayEvent.findUnique({ where: { eventId } });
  if (existing?.processedAt) return { duplicate: true };
  const row =
    existing ??
    (await prisma.gatewayEvent.create({ data: { eventId, type: body.event, payload: body as unknown as Prisma.InputJsonValue } }));

  try {
    const payment = body.payload.payment?.entity;
    switch (body.event) {
      case 'payment.captured':
      case 'order.paid': {
        if (!payment?.order_id) break;
        const intent = await prisma.paymentIntent.findUnique({ where: { gatewayOrderId: payment.order_id } });
        if (intent) await fulfil(intent.id, payment);
        else logger.warn({ orderId: payment.order_id }, 'captured payment for an unknown order');
        break;
      }
      case 'payment.failed':
        if (payment?.order_id) await markFailed(payment.order_id, payment.error_description ?? 'Payment failed');
        break;
      case 'refund.processed':
      case 'refund.failed': {
        const refund = body.payload.refund?.entity;
        if (refund) {
          await prisma.paymentRefund.updateMany({
            where: { gatewayRefundId: refund.id },
            data: { status: body.event === 'refund.processed' ? 'processed' : 'failed', processedAt: new Date() },
          });
        }
        break;
      }
      case 'transfer.processed':
      case 'transfer.failed':
        if (body.payload.transfer) await payouts.onTransferWebhook(body.event, body.payload.transfer.entity);
        break;
      case 'product.route.activated':
      case 'product.route.under_review':
      case 'product.route.needs_clarification':
        if (body.payload.merchant_product) {
          await payouts.onRouteProductWebhook(body.payload.merchant_product.entity, body.payload.merchant_product.data?.requirements);
        }
        break;
      default:
        break;
    }
    await prisma.gatewayEvent.update({ where: { id: row.id }, data: { processedAt: new Date(), error: null } });
    return { duplicate: false };
  } catch (err) {
    await prisma.gatewayEvent.update({ where: { id: row.id }, data: { error: String(err).slice(0, 500) } });
    throw err; // non-2xx: Razorpay retries
  }
}

// ── Reconciliation ─────────────────────────────────────────────

/**
 * Finishes payments whose confirmation never arrived (app closed, webhook lost): asks Razorpay
 * about recent unfinished intents, records captured ones, and expires abandoned ones.
 */
export async function reconcilePayments(now = new Date()) {
  const gateway = paymentGateway();
  if (gateway.name !== 'razorpay') return { checked: 0, fulfilled: 0, expired: 0 };
  const intents = await prisma.paymentIntent.findMany({
    where: {
      gateway: 'razorpay',
      status: { in: ['created', 'failed', 'processing'] },
      createdAt: { lt: new Date(now.getTime() - 2 * 60 * 1000), gt: new Date(now.getTime() - 3 * 24 * 3600 * 1000) },
    },
    take: 100,
    orderBy: { id: 'asc' },
  });
  let fulfilled = 0;
  let expired = 0;
  for (const intent of intents) {
    try {
      // A crash mid-way can leave "processing"; give it another go after 10 minutes.
      if (intent.status === 'processing') {
        if (now.getTime() - intent.updatedAt.getTime() < 10 * 60 * 1000) continue;
        await prisma.paymentIntent.update({ where: { id: intent.id }, data: { status: 'created' } });
      }
      const payments = await gateway.fetchOrderPayments(intent.gatewayOrderId);
      const captured = payments.find((p) => p.status === 'captured');
      if (captured) {
        await fulfil(intent.id, captured);
        fulfilled++;
      } else if (
        !payments.some((p) => p.status === 'authorized') &&
        now.getTime() - intent.createdAt.getTime() > REUSE_MS
      ) {
        await prisma.paymentIntent.updateMany({ where: { id: intent.id, status: { in: ['created', 'failed'] } }, data: { status: 'expired' } });
        expired++;
      }
    } catch (err) {
      logger.error({ err, intentId: intent.id }, 'reconcile failed for intent');
    }
  }
  return { checked: intents.length, fulfilled, expired };
}

/** Runs reconciliation every 10 minutes on one server at a time (Postgres advisory lock). */
export function startReconciliation() {
  if (paymentGateway().name !== 'razorpay') return;
  const run = async () => {
    try {
      const [{ locked }] = await prisma.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_lock(727272) AS locked`;
      if (!locked) return;
      try {
        const r = await reconcilePayments();
        if (r.checked) logger.info(r, 'payments reconciled');
        const p = await payouts.reconcilePayouts();
        if (p.accounts || p.sent) logger.info(p, 'payouts reconciled');
      } finally {
        await prisma.$queryRaw`SELECT pg_advisory_unlock(727272)`;
      }
    } catch (err) {
      logger.error({ err }, 'payments reconciliation failed');
    }
  };
  setInterval(run, 10 * 60 * 1000).unref();
  setTimeout(run, 30 * 1000).unref();
}

// ── Admin ──────────────────────────────────────────────────────

export async function adminListPayments(
  params: PaginationParams & { status?: string; purpose?: PaymentPurpose; q?: string; from?: Date; to?: Date },
) {
  const where: Prisma.PaymentIntentWhereInput = {
    gateway: { not: 'mock' },
    ...(params.status ? { status: params.status } : { status: { notIn: ['created', 'expired'] } }),
    ...(params.purpose ? { purpose: params.purpose } : {}),
    ...(params.from || params.to ? { createdAt: { ...(params.from ? { gte: params.from } : {}), ...(params.to ? { lt: params.to } : {}) } } : {}),
    ...(params.q
      ? {
          OR: [
            { gatewayPaymentId: params.q },
            { gatewayOrderId: params.q },
            ...(/^\d+$/.test(params.q) ? [{ id: Number(params.q) }, { entityId: Number(params.q) }] : []),
            { user: { mobile: { contains: params.q } } },
            { user: { profile: { name: { contains: params.q, mode: 'insensitive' } } } },
          ],
        }
      : {}),
  };
  const [items, total] = await Promise.all([
    prisma.paymentIntent.findMany({
      where,
      include: {
        user: { select: { id: true, mobile: true, profile: { select: { name: true } } } },
        refunds: true,
        transfer: { select: { id: true, status: true, amountPaise: true, feePaise: true, onHold: true, lastError: true } },
      },
      orderBy: { id: 'desc' },
      ...toPrismaPagination(params),
    }),
    prisma.paymentIntent.count({ where }),
  ]);
  const label = await entityLabels(items);
  return { items: items.map((i) => ({ ...i, label: label(i) })), meta: buildMeta(params.page, params.pageSize, total) };
}

/** "Order #12 · Anita's Kitchen", an event's or a group's title, for a page of payments. */
async function entityLabels(intents: { purpose: string; entityId: number }[]) {
  const ids = (purpose: string) => [...new Set(intents.filter((i) => i.purpose === purpose).map((i) => i.entityId))];
  const [orderRows, events, groups] = await Promise.all([
    prisma.order.findMany({ where: { id: { in: ids('order') } }, select: { id: true, orderKind: true, spProfile: { select: { name: true } } } }),
    prisma.event.findMany({ where: { id: { in: ids('event') } }, select: { id: true, title: true } }),
    prisma.interestGroup.findMany({ where: { id: { in: ids('group') } }, select: { id: true, title: true } }),
  ]);
  const labels = new Map<string, string>([
    ...orderRows.map((o) => [`order:${o.id}`, `${o.orderKind === 'booking' ? 'Booking' : 'Order'} #${o.id} · ${o.spProfile.name}`] as const),
    ...events.map((e) => [`event:${e.id}`, e.title] as const),
    ...groups.map((g) => [`group:${g.id}`, g.title] as const),
  ]);
  return (i: { purpose: string; entityId: number }) => labels.get(`${i.purpose}:${i.entityId}`) ?? `${i.purpose} #${i.entityId}`;
}

export async function adminGetPayment(id: number) {
  const intent = await prisma.paymentIntent.findUnique({
    where: { id },
    include: {
      user: { select: { id: true, mobile: true, email: true, profile: { select: { name: true } } } },
      refunds: { orderBy: { id: 'asc' } },
      transfer: {
        include: {
          payee: { select: { id: true, mobile: true, profile: { select: { name: true } }, payoutAccount: { select: { status: true, bankAccountLast4: true, ifsc: true } } } },
        },
      },
    },
  });
  if (!intent) throw ApiError.notFound("We couldn't find this payment");
  const label = await entityLabels([intent]);
  // The admin portal links the refund admin to these names.
  const adminIds = intent.refunds.map((r) => r.adminId).filter((a): a is number => a !== null);
  const admins = adminIds.length ? await prisma.admin.findMany({ where: { id: { in: adminIds } }, select: { id: true, name: true } }) : [];
  return {
    ...intent,
    label: label(intent),
    refunds: intent.refunds.map((r) => ({ ...r, adminName: admins.find((a) => a.id === r.adminId)?.name ?? null })),
  };
}

/** Headline numbers for the admin Payments page (real gateway payments only). */
export async function adminPaymentsSummary(now = new Date()) {
  // Midnight in India.
  const IST = 5.5 * 3600 * 1000;
  const DAY = 24 * 3600 * 1000;
  const today = new Date(Math.floor((now.getTime() + IST) / DAY) * DAY - IST);
  const monthAgo = new Date(now.getTime() - 30 * 24 * 3600 * 1000);
  const collected = (since?: Date) =>
    prisma.paymentIntent.aggregate({
      where: { gateway: 'razorpay', status: { in: ['paid', 'refunded', 'partially_refunded'] }, ...(since ? { paidAt: { gte: since } } : {}) },
      _sum: { amountPaise: true, refundedPaise: true },
      _count: true,
    });
  const [day, month, all, stuck, failedRefunds, payoutIssues, fees] = await Promise.all([
    collected(today),
    collected(monthAgo),
    collected(),
    prisma.paymentIntent.count({ where: { gateway: 'razorpay', status: 'processing', updatedAt: { lt: new Date(now.getTime() - 10 * 60 * 1000) } } }),
    prisma.paymentRefund.count({ where: { status: 'failed' } }),
    prisma.payoutTransfer.count({ where: { OR: [{ status: 'failed' }, { lastError: { not: null }, status: { not: 'cancelled' } }] } }),
    prisma.payoutTransfer.aggregate({ where: { status: { notIn: ['cancelled', 'reversed'] } }, _sum: { feePaise: true } }),
  ]);
  const view = (a: typeof day) => ({ count: a._count, amountPaise: a._sum.amountPaise ?? 0, refundedPaise: a._sum.refundedPaise ?? 0 });
  return {
    mode: paymentGateway().name,
    payoutsMode: payouts.payoutsEnabled() ? 'route' : 'off',
    today: view(day),
    last30Days: view(month),
    allTime: view(all),
    platformFeesPaise: fees._sum.feePaise ?? 0,
    attention: { stuckPayments: stuck, failedRefunds, payoutIssues },
  };
}
