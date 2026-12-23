import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { ApiError } from '../../utils/ApiError.js';
import { bumpUserStats } from '../../lib/stats.js';
import { emitNotification } from '../../lib/notify.js';
import { mockCharge } from '../../lib/payments.js';
import { refundEntityPayments } from '../payments/payments.service.js';
import { releaseEntityPayouts } from '../payouts/payouts.service.js';
import { resolveCoupon, redeemCoupon } from '../../lib/coupons.js';
import { isSlotOpen, timeToDate, dateOnly } from '../../lib/slots.js';
import { PLATFORM_FEE } from '../../lib/providerKind.js';
import { getCustomFieldsForProfile } from '../../lib/customFields.js';
import { advanceAmount, resolveAdvanceTerms, type AdvanceTerms } from '../../lib/advancePayment.js';

const orderInclude = {
  buyer: { select: { id: true, profile: { select: { name: true, photoUrl: true } } } },
  spProfile: { select: { id: true, userId: true, name: true, photoUrl: true } },
  items: { include: { product: { select: { id: true, name: true, photoUrl: true, quantityMetric: true } } } },
  payments: { orderBy: { createdAt: 'desc' as const } },
  scheduledSlot: true,
  deliveryAddress: { select: { fullAddress: true } },
};

const round2 = (n: number) => Math.round(n * 100) / 100;
/** ₹ amount for a message: whole rupees, or with paise when there are any. */
const rupees = (n: number) => (Number.isInteger(n) ? n.toFixed(0) : n.toFixed(2));

/** Where an order's payments stand, sent with every order. */
export interface PaymentSummary {
  /** What the next payment charges: the advance first, then whatever is left. */
  amountDue: number;
  amountPaid: number;
  balanceDue: number;
  /** The share charged at checkout: 100 is everything, 0 is nothing (the buyer pays later). */
  advancePercent: number;
  advanceAmount: number;
  /** "No Advance": the order is placed without paying, then paid from Order Tracking. */
  payLater: boolean;
}

type PaymentRow = { amount: Prisma.Decimal | number; paymentStatus: string };

/**
 * Where an order's payments stand (BUG-097). A product order follows the provider's advance
 * terms; a booking or direct payment (an amount the resident typed) is charged in full. The
 * provider's terms used to be read from `SpPaymentTerm`, which nothing fills in, so checkout
 * always charged everything.
 */
export function paymentSummary(
  order: { orderKind: string; totalAmount: Prisma.Decimal | number; payments?: PaymentRow[] },
  terms: AdvanceTerms | null,
): PaymentSummary {
  const total = Number(order.totalAmount);
  const paid = (order.payments ?? []).filter((p) => p.paymentStatus === 'paid');
  const amountPaid = round2(paid.reduce((s, p) => s + Number(p.amount), 0));
  const balanceDue = Math.max(round2(total - amountPaid), 0);
  const percent = order.orderKind === 'product' ? (terms?.percent ?? 100) : 100;
  const advance = advanceAmount(total, percent);
  return {
    amountDue: paid.length === 0 && advance > 0 ? advance : balanceDue,
    amountPaid,
    balanceDue,
    advancePercent: percent,
    advanceAmount: advance,
    payLater: percent === 0,
  };
}

type SummarisableOrder = { orderKind: string; spProfileId: number; totalAmount: Prisma.Decimal; payments: PaymentRow[] };

async function withPaymentSummary<T extends SummarisableOrder>(order: T | null): Promise<(T & PaymentSummary) | null> {
  if (!order) return null;
  const terms = order.orderKind === 'product' ? await resolveAdvanceTerms(order.spProfileId) : null;
  return { ...order, ...paymentSummary(order, terms) };
}

/** [withPaymentSummary] for a list, reading each provider's terms once. */
async function withPaymentSummaries<T extends SummarisableOrder>(orders: T[]): Promise<(T & PaymentSummary)[]> {
  const terms = new Map<number, Promise<AdvanceTerms | null>>();
  const termsOf = (spProfileId: number) => {
    let t = terms.get(spProfileId);
    if (!t) terms.set(spProfileId, (t = resolveAdvanceTerms(spProfileId)));
    return t;
  };
  return Promise.all(
    orders.map(async (o) => ({
      ...o,
      ...paymentSummary(o, o.orderKind === 'product' ? await termsOf(o.spProfileId) : null),
    })),
  );
}

// ── Fees ─────────────────────────────────────────────────────
export interface OrderFees {
  subtotal: number;
  deliveryCharge: number;
  packagingCharge: number;
  platformFee: number;
  discount: number;
  total: number;
  couponId?: number;
  freeDeliveryThreshold: number | null;
  freeDeliveryRemaining: number;
}

/** A menu-type SP's Delivery settings, resolved from their admin-configured custom fields
 *  (category 'delivery') rather than fixed columns — see [resolveDeliverySettings]. */
interface DeliverySettings {
  deliveryCharge: number;
  freeDeliveryThreshold: number | null;
  packagingCharge: number;
  asPerActuals: boolean;
}

/**
 * Resolves Delivery settings from the SP's admin-configured 'delivery'-category custom
 * fields, matched by field name (case-insensitive) — the same best-effort-by-name pattern
 * already used for payment-category fields elsewhere (see `createDirectPayment`). A field
 * that's unanswered or missing (e.g. a conditional field hidden behind "Shipping Charges: No")
 * simply defaults to 0/null/false, which is exactly the "not applicable" behavior wanted.
 */
async function resolveDeliverySettings(spProfileId: number): Promise<DeliverySettings> {
  const fields = await getCustomFieldsForProfile(spProfileId);
  const byName = (name: string) =>
    fields.find((f) => f.category === 'delivery' && f.fieldName.trim().toLowerCase() === name.toLowerCase())?.value;
  const num = (v: string | undefined) => {
    const n = Number(v);
    return v != null && v.trim() !== '' && Number.isFinite(n) ? n : null;
  };
  return {
    deliveryCharge: num(byName('Below Threshold')) ?? 0,
    freeDeliveryThreshold: num(byName('Free Delivery Threshold')),
    packagingCharge: num(byName('Packaging charges')) ?? 0,
    asPerActuals: byName('As Per Actuals') === 'true',
  };
}

/** Fee breakdown for a PRODUCT order (delivery/packaging/platform + coupon). */
async function computeProductFees(
  delivery: DeliverySettings,
  subtotal: number,
  deliveryType: 'home_delivery' | 'pickup',
  couponCode?: string,
): Promise<OrderFees> {
  const threshold = delivery.freeDeliveryThreshold;
  const meetsThreshold = threshold != null && subtotal >= threshold;
  const deliveryCharge =
    deliveryType === 'home_delivery' && !meetsThreshold && !delivery.asPerActuals ? delivery.deliveryCharge : 0;
  const packagingCharge = delivery.packagingCharge;
  const platformFee = subtotal > 0 ? PLATFORM_FEE : 0;
  const coupon = await resolveCoupon(couponCode, subtotal);
  const discount = coupon?.discount ?? 0;
  const total = Math.max(subtotal + deliveryCharge + packagingCharge + platformFee - discount, 0);
  return {
    subtotal,
    deliveryCharge,
    packagingCharge,
    platformFee,
    discount,
    total,
    couponId: coupon?.couponId,
    freeDeliveryThreshold: threshold,
    freeDeliveryRemaining: threshold != null && !meetsThreshold ? Math.max(threshold - subtotal, 0) : 0,
  };
}

/** Snapshot + validate product line items against the SP's catalogue. */
async function buildItemRows(
  spProfileId: number,
  items: { productId: number; quantity?: number; customizationNotes?: string }[],
) {
  const productIds = items.map((i) => i.productId);
  const products = await prisma.spProduct.findMany({ where: { id: { in: productIds }, profileId: spProfileId } });
  if (products.length !== new Set(productIds).size) throw ApiError.badRequest('Something in your cart is no longer available. Remove it and try again.');
  const priceOf = new Map(products.map((p) => [p.id, Number(p.price ?? 0)]));
  return items.map((i) => {
    const qty = i.quantity && i.quantity > 0 ? i.quantity : 1;
    const unit = priceOf.get(i.productId) ?? 0;
    return {
      productId: i.productId,
      quantity: qty,
      unitPrice: unit,
      totalPrice: Math.round(unit * qty * 100) / 100,
      customizationNotes: i.customizationNotes,
    };
  });
}

// ── Quote (cart fee breakdown + coupon preview, no persistence) ──
export interface QuoteInput {
  spProfileId: number;
  orderKind?: 'product' | 'booking';
  items?: { productId: number; quantity?: number }[];
  rateType?: 'per_session' | 'monthly' | 'hourly';
  deliveryType?: 'home_delivery' | 'pickup';
  couponCode?: string;
}

/** A quote, with what checkout charges now and what's left for later (BUG-097). */
export type OrderQuote = OrderFees & { advancePercent: number; advanceAmount: number; payLater: boolean };

export async function quoteOrder(data: QuoteInput): Promise<OrderQuote> {
  const sp = await prisma.profile.findUnique({ where: { id: data.spProfileId }, select: { id: true } });
  if (!sp) throw ApiError.notFound('This provider is no longer available');

  if (data.orderKind === 'booking') {
    const rate = await requireRate(data.spProfileId, data.rateType);
    const coupon = await resolveCoupon(data.couponCode, rate);
    const discount = coupon?.discount ?? 0;
    const total = Math.max(rate - discount, 0);
    return {
      subtotal: rate,
      deliveryCharge: 0,
      packagingCharge: 0,
      platformFee: 0,
      discount,
      total,
      couponId: coupon?.couponId,
      freeDeliveryThreshold: null,
      freeDeliveryRemaining: 0,
      advancePercent: 100,
      advanceAmount: total,
      payLater: false,
    };
  }

  const rows = await buildItemRows(data.spProfileId, (data.items ?? []).map((i) => ({ ...i })));
  const subtotal = rows.reduce((s, r) => s + r.totalPrice, 0);
  const delivery = await resolveDeliverySettings(data.spProfileId);
  const fees = await computeProductFees(delivery, subtotal, data.deliveryType ?? 'pickup', data.couponCode);
  const percent = (await resolveAdvanceTerms(data.spProfileId))?.percent ?? 100;
  return { ...fees, advancePercent: percent, advanceAmount: advanceAmount(fees.total, percent), payLater: percent === 0 };
}

// ── Product order ────────────────────────────────────────────
export interface PlaceOrderInput {
  spProfileId: number;
  items: { productId: number; quantity?: number; customizationNotes?: string }[];
  deliveryType?: 'home_delivery' | 'pickup';
  deliveryAddressId?: number;
  couponCode?: string;
  specialInstructions?: string;
  deliveryTimeWindow?: string;
  scheduledSlot?: { date: string; startTime: string; endTime: string };
}

export async function placeOrder(buyerId: number, data: PlaceOrderInput) {
  if (!data.items.length) throw ApiError.badRequest('Your cart is empty');

  const sp = await prisma.profile.findUnique({
    where: { id: data.spProfileId },
    select: { id: true, userId: true, name: true },
  });
  if (!sp) throw ApiError.notFound('This provider is no longer available');
  if (sp.userId === buyerId) throw ApiError.badRequest('You cannot order from yourself');

  const itemRows = await buildItemRows(data.spProfileId, data.items);
  const subtotal = itemRows.reduce((s, r) => s + r.totalPrice, 0);
  const deliveryType = data.deliveryType ?? 'pickup';
  const delivery = await resolveDeliverySettings(data.spProfileId);
  const fees = await computeProductFees(delivery, subtotal, deliveryType, data.couponCode);

  // Each slot is single-booking (capacity 1) — reject if it was taken in the meantime.
  const slot = data.scheduledSlot;
  if (slot && !(await isSlotOpen(data.spProfileId, slot))) {
    throw ApiError.conflict('That time slot was just taken. Please pick another.');
  }

  const { id: orderId } = await prisma.$transaction(
    async (tx) => {
      const created = await tx.order.create({
        data: {
          buyerId,
          spProfileId: data.spProfileId,
          orderKind: 'product',
          status: 'placed',
          deliveryType,
          deliveryAddressId: data.deliveryAddressId,
          subtotal,
          deliveryCharge: fees.deliveryCharge,
          packagingCharge: fees.packagingCharge,
          platformFee: fees.platformFee,
          discountApplied: fees.discount,
          totalAmount: fees.total,
          couponId: fees.couponId,
          specialInstructions: data.specialInstructions,
          deliveryTimeWindow: data.deliveryTimeWindow,
          items: { create: itemRows },
        },
        select: { id: true },
      });
      if (slot) await lockSlot(tx, data.spProfileId, buyerId, created.id, slot);
      return created;
    },
    { timeout: 15_000 },
  );
  if (fees.couponId) await redeemCoupon(fees.couponId, buyerId, 'order', orderId);

  await emitNotification({
    userId: sp.userId,
    title: 'New order',
    body: `You received a new order (₹${fees.total.toFixed(0)})`,
    type: 'order_update',
    entityType: 'order',
    entityId: orderId,
  });
  return withPaymentSummary(await prisma.order.findUnique({ where: { id: orderId }, include: orderInclude }));
}

// ── Service booking (request → accept → pay) ─────────────────
export interface PlaceBookingInput {
  spProfileId: number;
  rateType: 'per_session' | 'monthly' | 'hourly';
  scheduledSlot?: { date: string; startTime: string; endTime: string };
  couponCode?: string;
  note?: string;
}

const RATE_LABEL: Record<string, string> = { per_session: 'per session', monthly: 'monthly', hourly: 'hourly' };

async function requireRate(spProfileId: number, rateType?: string): Promise<number> {
  if (!rateType) throw ApiError.badRequest('Pick a rate');
  const rate = await prisma.spRate.findFirst({ where: { profileId: spProfileId, rateType, isActive: true } });
  if (!rate) throw ApiError.badRequest('This price option is no longer available. Pick another.');
  return Number(rate.amount);
}

export async function placeBooking(buyerId: number, data: PlaceBookingInput) {
  const sp = await prisma.profile.findUnique({ where: { id: data.spProfileId }, select: { id: true, userId: true } });
  if (!sp) throw ApiError.notFound('This provider is no longer available');
  if (sp.userId === buyerId) throw ApiError.badRequest('You cannot book yourself');

  const rateAmount = await requireRate(data.spProfileId, data.rateType);
  const coupon = await resolveCoupon(data.couponCode, rateAmount);
  const discount = coupon?.discount ?? 0;
  const total = Math.max(rateAmount - discount, 0);

  const slot = data.scheduledSlot;
  if (slot && !(await isSlotOpen(data.spProfileId, slot))) {
    throw ApiError.conflict('That time slot was just taken. Please pick another.');
  }

  const { id: orderId } = await prisma.$transaction(
    async (tx) => {
      const created = await tx.order.create({
        data: {
          buyerId,
          spProfileId: data.spProfileId,
          orderKind: 'booking',
          status: 'requested',
          subtotal: rateAmount,
          rateType: data.rateType,
          rateAmount,
          discountApplied: discount,
          totalAmount: total,
          couponId: coupon?.couponId,
          specialInstructions: data.note,
        },
        select: { id: true },
      });
      if (slot) await lockSlot(tx, data.spProfileId, buyerId, created.id, slot);
      return created;
    },
    { timeout: 15_000 },
  );
  if (coupon) await redeemCoupon(coupon.couponId, buyerId, 'order', orderId);

  await emitNotification({
    userId: sp.userId,
    title: 'New booking request',
    body: `You have a new ${RATE_LABEL[data.rateType]} booking request`,
    type: 'enquiry',
    entityType: 'order',
    entityId: orderId,
  });
  return withPaymentSummary(await prisma.order.findUnique({ where: { id: orderId }, include: orderInclude }));
}

/**
 * Instant "pay this provider" for non-menu (service) SPs — no request/accept step, unlike
 * `placeBooking`. Used from the SP profile's "Make Payment" action. Menu/product SPs never
 * call this: their payment always goes through a real placed order instead.
 *
 * The amount is entered by the resident (services are priced by direct negotiation with the
 * SP — the "Payment & Fee" rate shown on the profile is a reference, not a fixed charge), so
 * it's taken as-is from the caller rather than resolved from `SpRate`/custom fields.
 */
export async function createDirectPayment(buyerId: number, spProfileId: number, amount: number) {
  const sp = await prisma.profile.findUnique({ where: { id: spProfileId }, select: { id: true, userId: true } });
  if (!sp) throw ApiError.notFound('This provider is no longer available');
  if (sp.userId === buyerId) throw ApiError.badRequest('You cannot pay yourself');

  // Cosmetic context on the order only — best-effort, never blocks creation.
  const fields = (await getCustomFieldsForProfile(spProfileId, { onlyAnswered: true })).filter(
    (f) => f.category === 'payment',
  );
  const typeValue = fields.find((f) => /payment type/i.test(f.fieldName))?.value?.toLowerCase() ?? '';
  const rateType = typeValue.includes('month') ? 'monthly' : typeValue.includes('session') ? 'per_session' : null;

  const order = await prisma.order.create({
    data: {
      buyerId,
      spProfileId,
      orderKind: 'booking',
      status: 'accepted',
      subtotal: amount,
      totalAmount: amount,
      rateType,
      rateAmount: amount,
      acceptedAt: new Date(),
    },
  });
  return withPaymentSummary(await prisma.order.findUnique({ where: { id: order.id }, include: orderInclude }));
}

/** Materialize + lock a slot for an order (used by both product and booking placement). */
async function lockSlot(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  spProfileId: number,
  buyerId: number,
  orderId: number,
  slot: { date: string; startTime: string; endTime: string },
) {
  const booked = await tx.spScheduleSlot.create({
    data: {
      profileId: spProfileId,
      slotDate: dateOnly(slot.date),
      startTime: timeToDate(slot.startTime),
      endTime: timeToDate(slot.endTime),
      isAvailable: false,
      bookedBy: buyerId,
      orderId,
    },
    select: { id: true },
  });
  await tx.order.update({ where: { id: orderId }, data: { scheduledSlotId: booked.id } });
}

// ── Reads ────────────────────────────────────────────────────
export async function getOrder(id: number, viewerId: number) {
  const order = await prisma.order.findUnique({ where: { id }, include: orderInclude });
  if (!order) throw ApiError.notFound("We couldn't find this order");
  if (order.buyerId !== viewerId && order.spProfile.userId !== viewerId) {
    throw ApiError.forbidden('You cannot view this order');
  }
  return withPaymentSummary(order);
}

// ── Payments "seen" marker (profile → Payments badge) ────────
/** When the member last opened Payments. Stored on the user so every device agrees. */
export async function paymentsSeen(userId: number) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { paymentsSeenAt: true } });
  if (!user) throw ApiError.notFound('This person is no longer on Link Local');
  return { seenAt: user.paymentsSeenAt };
}

/** Payments was opened: everything up to now (server time) has been seen. */
export async function markPaymentsSeen(userId: number) {
  const user = await prisma.user.update({
    where: { id: userId },
    data: { paymentsSeenAt: new Date() },
    select: { paymentsSeenAt: true },
  });
  return { seenAt: user.paymentsSeenAt };
}

export async function myOrders(buyerId: number) {
  return withPaymentSummaries(
    await prisma.order.findMany({ where: { buyerId }, orderBy: { placedAt: 'desc' }, include: orderInclude }),
  );
}

export async function incomingOrders(spUserId: number) {
  return withPaymentSummaries(
    await prisma.order.findMany({
      where: { spProfile: { userId: spUserId } },
      orderBy: { placedAt: 'desc' },
      include: orderInclude,
    }),
  );
}

// ── Accept / Reject (SP) ─────────────────────────────────────
async function requireSpOrder(orderId: number, spUserId: number) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { spProfile: { select: { userId: true } } },
  });
  if (!order) throw ApiError.notFound("We couldn't find this order");
  if (order.spProfile.userId !== spUserId) throw ApiError.forbidden("You can't change this order.");
  return order;
}

const statusWords = (status: string) => status.replace(/_/g, ' ');

/** SP accepts: product placed→confirmed; booking requested→accepted (buyer then pays). */
export async function acceptOrder(orderId: number, spUserId: number) {
  const order = await requireSpOrder(orderId, spUserId);
  const isBooking = order.orderKind === 'booking';
  const from = isBooking ? 'requested' : 'placed';
  if (order.status !== from) throw ApiError.badRequest(`You can't accept this order: it's already ${statusWords(order.status)}.`);
  const updated = await prisma.order.update({
    where: { id: orderId },
    data: {
      status: isBooking ? 'accepted' : 'confirmed',
      acceptedAt: new Date(),
      ...(isBooking ? {} : { confirmedAt: new Date() }),
    },
    include: orderInclude,
  });
  await emitNotification({
    userId: order.buyerId,
    title: isBooking ? 'Request confirmed' : 'Order accepted',
    body: isBooking ? 'Your booking request was accepted — confirm & pay to finalise.' : `Order #${orderId} was accepted`,
    type: 'order_update',
    entityType: 'order',
    entityId: orderId,
  });
  return withPaymentSummary(updated);
}

/** SP rejects: frees any held slot and notifies the buyer. */
export async function rejectOrder(orderId: number, spUserId: number, reason?: string) {
  const order = await requireSpOrder(orderId, spUserId);
  if (['completed', 'cancelled', 'rejected'].includes(order.status)) {
    throw ApiError.badRequest(`You can't decline this order: it's already ${statusWords(order.status)}.`);
  }
  const updated = await prisma.order.update({
    where: { id: orderId },
    data: { status: 'rejected', rejectedAt: new Date(), cancellationReason: reason },
    include: orderInclude,
  });
  await freeSlot(orderId);
  // Anything already paid goes back in full.
  await refundEntityPayments('order', orderId, `${order.orderKind === 'booking' ? 'booking' : 'order'} #${orderId} was declined`);
  await emitNotification({
    userId: order.buyerId,
    title: order.orderKind === 'booking' ? 'Request declined' : 'Order declined',
    body: `Your request was declined${reason ? `: ${reason}` : ''}`,
    type: 'order_update',
    entityType: 'order',
    entityId: orderId,
  });
  return withPaymentSummary(updated);
}

// ── Fulfilment status (SP) + cancel (buyer/SP) ───────────────
const STATUS_FLOW = ['placed', 'confirmed', 'in_progress', 'delivered', 'completed'];
const STAMP: Record<string, string> = {
  confirmed: 'confirmedAt',
  delivered: 'deliveredAt',
  completed: 'completedAt',
  cancelled: 'cancelledAt',
};

export async function updateOrderStatus(orderId: number, actorUserId: number, status: string, reason?: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { spProfile: { select: { userId: true } } },
  });
  if (!order) throw ApiError.notFound("We couldn't find this order");

  const isBuyer = order.buyerId === actorUserId;
  const isSp = order.spProfile.userId === actorUserId;
  if (!isBuyer && !isSp) throw ApiError.forbidden("You can't change this order.");

  // Buyers may only cancel; SPs drive the fulfilment flow.
  if (status === 'cancelled') {
    // allowed for either party
  } else if (!isSp) {
    throw ApiError.forbidden('Only the seller can update this order');
  } else if (!STATUS_FLOW.includes(status)) {
    throw ApiError.badRequest("This order can't be changed that way.");
  }

  const updated = await prisma.order.update({
    where: { id: orderId },
    data: {
      status,
      cancellationReason: status === 'cancelled' ? reason : undefined,
      ...(STAMP[status] ? { [STAMP[status]]: new Date() } : {}),
    },
    include: orderInclude,
  });

  if (status === 'completed') await bumpUserStats(order.spProfile.userId, { ordersReceived: 1 });
  // It reached the buyer: the provider's held share can go to them now.
  if (status === 'delivered' || status === 'completed') await releaseEntityPayouts('order', orderId);
  // Cancelling frees any slot this order held so it re-opens for other residents.
  if (status === 'cancelled') await freeSlot(orderId);
  // Refunded in full when the seller cancels, or the buyer cancels before the seller accepted.
  // Otherwise an admin decides (Payments in the admin portal).
  if (status === 'cancelled' && (isSp || order.status === 'placed')) {
    await refundEntityPayments('order', orderId, `order #${orderId} was cancelled`);
  }

  const notifyUser = isSp ? order.buyerId : order.spProfile.userId;
  await emitNotification({
    userId: notifyUser,
    title: 'Order update',
    body: `Order #${orderId} is now ${statusWords(status)}`,
    type: 'order_update',
    entityType: 'order',
    entityId: orderId,
  });

  const withSummary = (await withPaymentSummary(updated))!;
  // The order has reached the buyer with something still owed (an advance order's balance, or
  // a pay-later order): remind them where to pay it (BUG-097). Once, on delivery, or on
  // completion when the seller skipped "delivered".
  const reachedBuyer = status === 'delivered' || (status === 'completed' && order.status !== 'delivered');
  if (order.orderKind === 'product' && reachedBuyer && withSummary.balanceDue > 0) {
    await emitNotification({
      userId: order.buyerId,
      title: 'Balance due',
      body: `₹${rupees(withSummary.balanceDue)} is left to pay for order #${orderId}. Pay it from My Orders.`,
      type: 'payment',
      entityType: 'order',
      entityId: orderId,
    });
  }
  return withSummary;
}

async function freeSlot(orderId: number) {
  await prisma.spScheduleSlot.updateMany({
    where: { orderId, isAvailable: false },
    data: { isAvailable: true, bookedBy: null, orderId: null },
  });
}

// ── Payment ──────────────────────────────────────────────────
/** A payment that cleared, from the gateway (or the mock). */
export interface ClearedPayment {
  transactionRef: string;
  paidAt: Date;
  paymentMethod?: string;
  paymentSubMethod?: string;
  /** The amount the payment was started for; recording refuses if what's due changed since. */
  expectedAmount?: number;
}

async function payableOrder(orderId: number, buyerId: number) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { spProfile: { select: { userId: true } } },
  });
  if (!order) throw ApiError.notFound("We couldn't find this order");
  if (order.buyerId !== buyerId) throw ApiError.forbidden("You can't change this order.");
  if (order.status === 'cancelled' || order.status === 'rejected') {
    throw ApiError.badRequest(`This order was ${statusWords(order.status)}, so it can't be paid`);
  }
  // A booking must be accepted by the SP before the resident can pay.
  if (order.orderKind === 'booking' && order.status !== 'accepted') {
    throw ApiError.badRequest("You can pay once the provider accepts this booking.");
  }
  return order;
}

/** What the buyer pays next for this order (the advance, then the balance), checking they can. */
export async function orderPaymentQuote(orderId: number, buyerId: number) {
  const order = await payableOrder(orderId, buyerId);
  const terms = order.orderKind === 'product' ? await resolveAdvanceTerms(order.spProfileId) : null;
  const paid = await prisma.orderPayment.findMany({ where: { orderId, paymentStatus: 'paid' }, select: { amount: true, paymentStatus: true } });
  const summary = paymentSummary({ ...order, payments: paid }, terms);
  if (paid.length > 0 && summary.balanceDue <= 0) throw ApiError.conflict('This order is already paid');
  return { amount: summary.amountDue, title: `Order #${orderId}` };
}

/**
 * Records a cleared payment against the order: the advance first, then the balance (BUG-097);
 * never more than the total. The server decides the amount and kind, whatever the app sends.
 * The check and the insert run under a row lock on the order, so two requests arriving together
 * (e.g. the app's timeout retry re-sending on a slow cold start) can't both get past it.
 */
export async function recordOrderPayment(orderId: number, buyerId: number, cleared: ClearedPayment) {
  const order = await payableOrder(orderId, buyerId);
  const terms = order.orderKind === 'product' ? await resolveAdvanceTerms(order.spProfileId) : null;
  const { payment, amount, balanceAfter, isBalance } = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
    const paid = await tx.orderPayment.findMany({
      where: { orderId, paymentStatus: 'paid' },
      select: { amount: true, paymentStatus: true },
    });
    const summary = paymentSummary({ ...order, payments: paid }, terms);
    if (paid.length > 0 && summary.balanceDue <= 0) throw ApiError.conflict('This order is already paid');
    const amount = summary.amountDue;
    if (cleared.expectedAmount !== undefined && Math.round(cleared.expectedAmount * 100) !== Math.round(amount * 100)) {
      throw ApiError.conflict('The amount due changed since the payment started');
    }
    // 'advance' is paid before the order is settled; 'final' settles it after an earlier
    // payment, or pays a no-advance order in one go.
    const paymentType = paid.length > 0 || summary.payLater ? 'final' : 'advance';

    const created = await tx.orderPayment.create({
      data: {
        orderId,
        amount,
        paymentType,
        paymentMethod: cleared.paymentMethod ?? 'upi',
        paymentSubMethod: cleared.paymentSubMethod,
        paymentStatus: 'paid',
        transactionRef: cleared.transactionRef,
        paidAt: cleared.paidAt,
      },
    });
    // Paying a booking confirms it.
    if (order.orderKind === 'booking' && order.status === 'accepted') {
      await tx.order.update({ where: { id: orderId }, data: { status: 'confirmed', confirmedAt: new Date() } });
    }
    return { payment: created, amount, balanceAfter: round2(summary.balanceDue - amount), isBalance: paid.length > 0 };
  });
  await bumpUserStats(order.spProfile.userId, { paymentReceivedTotal: amount });
  await emitNotification({
    userId: order.spProfile.userId,
    title: 'Payment received',
    body: isBalance
      ? `Balance of ₹${rupees(amount)} received for order #${orderId}. It's fully paid.`
      : balanceAfter > 0
        ? `Advance of ₹${rupees(amount)} received for order #${orderId} (₹${rupees(balanceAfter)} still due)`
        : `Payment of ₹${rupees(amount)} received for order #${orderId}`,
    type: 'payment',
    entityType: 'order',
    entityId: orderId,
  });
  return payment;
}

/** The mock gateway's one-step payment (PAYMENTS_MODE=mock; the current app's "Pay"). */
export async function payOrder(
  orderId: number,
  buyerId: number,
  opts: { paymentType?: string; paymentMethod?: string; paymentSubMethod?: string } = {},
) {
  const charge = mockCharge(0); // MOCK gateway
  return recordOrderPayment(orderId, buyerId, {
    transactionRef: charge.transactionRef,
    paidAt: charge.paidAt,
    paymentMethod: opts.paymentMethod,
    paymentSubMethod: opts.paymentSubMethod,
  });
}
