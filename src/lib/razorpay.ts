import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from './logger.js';

/** The parts of a Razorpay payment we use. */
export interface GatewayPayment {
  id: string;
  order_id: string | null;
  amount: number; // paise
  currency: string;
  status: 'created' | 'authorized' | 'captured' | 'refunded' | 'failed';
  method?: string;
  bank?: string | null;
  wallet?: string | null;
  card?: { network?: string } | null;
  error_description?: string | null;
}

export interface GatewayOrder {
  id: string;
  amount: number;
  currency: string;
  status: string;
}

export interface GatewayRefund {
  id: string;
  payment_id: string;
  amount: number;
  status: 'pending' | 'processed' | 'failed';
}

/** A Route transfer from a payment to a payee's linked account. */
export interface GatewayTransfer {
  id: string;
  recipient: string;
  amount: number;
  status: 'created' | 'pending' | 'processed' | 'failed' | 'reversed' | 'partially_reversed';
  on_hold: boolean;
  on_hold_until?: number | null;
  error?: { description?: string | null } | null;
}

/** Razorpay's state of a payee's Route product (linked account activation). */
export interface GatewayRouteProduct {
  accountId: string;
  productId: string;
  /** requested | needs_clarification | under_review | activated | suspended */
  activationStatus: string;
  requirements: { field: string; reason: string; description?: string }[];
}

export interface LinkedAccountInput {
  referenceId: string;
  legalName: string;
  displayName: string;
  businessType: 'individual' | 'proprietorship';
  pan: string;
  email?: string;
  phone?: string;
  bank: { accountNumber: string; ifsc: string; beneficiaryName: string };
  notes: Record<string, string>;
}

export interface PaymentGateway {
  name: 'razorpay' | 'mock';
  /** The public key the app opens checkout with (mock: "mock"). */
  keyId: string;
  createOrder(input: { amountPaise: number; receipt: string; notes: Record<string, string> }): Promise<GatewayOrder>;
  fetchPayment(paymentId: string): Promise<GatewayPayment>;
  fetchOrderPayments(orderId: string): Promise<GatewayPayment[]>;
  refund(paymentId: string, input: { amountPaise: number; notes: Record<string, string> }): Promise<GatewayRefund>;
  // Route (payouts)
  createLinkedAccount(input: LinkedAccountInput): Promise<GatewayRouteProduct>;
  fetchRouteProduct(accountId: string, productId: string): Promise<GatewayRouteProduct>;
  updateSettlementAccount(
    accountId: string,
    productId: string,
    bank: LinkedAccountInput['bank'],
  ): Promise<GatewayRouteProduct>;
  createTransfer(
    paymentId: string,
    input: { account: string; amountPaise: number; onHoldUntil: number | null; notes: Record<string, string> },
  ): Promise<GatewayTransfer>;
  releaseTransfer(transferId: string): Promise<GatewayTransfer>;
  reverseTransfer(transferId: string, amountPaise: number): Promise<{ id: string; amount: number }>;
}

/** HMAC-SHA256 hex digest, compared in constant time. */
function hmacMatches(payload: string, secret: string, signature: string): boolean {
  const expected = createHmac('sha256', secret).update(payload).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Checkout's success callback signature: HMAC(order_id|payment_id, key secret). */
export function paymentSignatureValid(orderId: string, paymentId: string, signature: string): boolean {
  return !!env.RAZORPAY_KEY_SECRET && hmacMatches(`${orderId}|${paymentId}`, env.RAZORPAY_KEY_SECRET, signature);
}

/** Webhook signature: HMAC(raw request body, webhook secret). */
export function webhookSignatureValid(rawBody: Buffer, signature: string | undefined): boolean {
  return !!signature && !!env.RAZORPAY_WEBHOOK_SECRET && hmacMatches(rawBody.toString('utf8'), env.RAZORPAY_WEBHOOK_SECRET, signature);
}

// ── Razorpay REST API ──────────────────────────────────────────

interface RouteProductBody {
  id: string;
  account_id?: string;
  activation_status: string;
  requirements?: { field_reference?: string; reason_code?: string; description?: string }[];
}

const routeProduct = (accountId: string, p: RouteProductBody): GatewayRouteProduct => ({
  accountId,
  productId: p.id,
  activationStatus: p.activation_status,
  requirements: (p.requirements ?? []).map((r) => ({
    field: r.field_reference ?? '',
    reason: r.reason_code ?? '',
    description: r.description,
  })),
});

function razorpayGateway(): PaymentGateway {
  const auth = 'Basic ' + Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64');
  /** Linked accounts live under /v2; everything else under /v1. */
  const v2 = (path: string) => `${env.RAZORPAY_API_BASE.replace(/\/v1$/, '/v2')}${path}`;
  async function call<T>(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<T> {
    const res = await fetch(path.startsWith('http') ? path : `${env.RAZORPAY_API_BASE}${path}`, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => ({}))) as { error?: { description?: string; code?: string } } & T;
    if (!res.ok) {
      logger.error({ path, status: res.status, error: json.error }, 'razorpay call failed');
      // Razorpay refusing a payee's details (PAN, name mismatch, bank account) is theirs to fix.
      if (path.includes('/accounts') && [400, 409, 422].includes(res.status)) {
        throw ApiError.badRequest(json.error?.description ?? 'Razorpay could not accept these details');
      }
      throw new ApiError(502, `Payment gateway error: ${json.error?.description ?? res.status}`);
    }
    return json;
  }
  return {
    name: 'razorpay',
    keyId: env.RAZORPAY_KEY_ID!,
    createOrder: ({ amountPaise, receipt, notes }) =>
      call<GatewayOrder>('POST', '/orders', { amount: amountPaise, currency: 'INR', receipt, notes, payment_capture: 1 }),
    fetchPayment: (id) => call<GatewayPayment>('GET', `/payments/${encodeURIComponent(id)}`),
    fetchOrderPayments: async (orderId) =>
      (await call<{ items: GatewayPayment[] }>('GET', `/orders/${encodeURIComponent(orderId)}/payments`)).items,
    refund: async (paymentId, { amountPaise, notes }) => {
      const path = `/payments/${encodeURIComponent(paymentId)}/refund`;
      const body = { amount: amountPaise, speed: 'normal', notes };
      try {
        return await call<GatewayRefund>('POST', path, body);
      } catch (err) {
        // Razorpay answers a refund that follows another on the same payment within a second or
        // two with "invalid request sent" (seen in test mode). Nothing was created, so try once more.
        if (!(err instanceof ApiError) || !err.message.includes('invalid request sent')) throw err;
        await new Promise((r) => setTimeout(r, 3000));
        try {
          return await call<GatewayRefund>('POST', path, body);
        } catch (again) {
          if (again instanceof ApiError && again.message.includes('invalid request sent')) {
            throw new ApiError(502, 'Razorpay is still working on the previous refund for this payment. Try again in a minute.');
          }
          throw again;
        }
      }
    },

    // One call creates the linked account, its Route product and the bank account it settles to.
    createLinkedAccount: async (a) => {
      const body = await call<{ id: string; product_config: RouteProductBody }>('POST', v2('/accounts'), {
        type: 'route',
        tnc_accepted: true,
        reference_id: a.referenceId,
        legal_business_name: a.legalName,
        customer_facing_business_name: a.displayName,
        business_type: a.businessType,
        ...(a.email ? { email: a.email } : {}),
        ...(a.phone ? { phone: a.phone } : {}),
        // An individual's PAN goes on the stakeholder; a proprietorship also gives it as the business PAN.
        ...(a.businessType === 'proprietorship' ? { legal_info: { pan: a.pan } } : {}),
        stakeholder: { name: a.legalName, ...(a.email ? { email: a.email } : {}), kyc: { pan: a.pan } },
        settlement_accounts: [
          {
            method: 'bank_account',
            bank_account: {
              account_number: a.bank.accountNumber,
              beneficiary_name: a.bank.beneficiaryName,
              code_type: 'ifsc',
              code: a.bank.ifsc,
              currency: 'INR',
              is_default: true,
            },
          },
        ],
        notes: a.notes,
      });
      return routeProduct(body.id, body.product_config);
    },
    fetchRouteProduct: async (accountId, productId) =>
      routeProduct(
        accountId,
        await call<RouteProductBody>('GET', v2(`/accounts/${encodeURIComponent(accountId)}/products/${encodeURIComponent(productId)}`)),
      ),
    updateSettlementAccount: async (accountId, productId, bank) =>
      routeProduct(
        accountId,
        await call<RouteProductBody>('PATCH', v2(`/accounts/${encodeURIComponent(accountId)}/products/${encodeURIComponent(productId)}`), {
          settlements: { account_number: bank.accountNumber, ifsc_code: bank.ifsc, beneficiary_name: bank.beneficiaryName },
          tnc_accepted: true,
        }),
      ),
    createTransfer: async (paymentId, { account, amountPaise, onHoldUntil, notes }) =>
      (
        await call<{ items: GatewayTransfer[] }>('POST', `/payments/${encodeURIComponent(paymentId)}/transfers`, {
          transfers: [
            {
              account,
              amount: amountPaise,
              currency: 'INR',
              notes,
              linked_account_notes: Object.keys(notes),
              on_hold: onHoldUntil !== null,
              ...(onHoldUntil !== null ? { on_hold_until: onHoldUntil } : {}),
            },
          ],
        })
      ).items[0],
    releaseTransfer: (transferId) => call<GatewayTransfer>('PATCH', `/transfers/${encodeURIComponent(transferId)}`, { on_hold: false }),
    reverseTransfer: (transferId, amountPaise) =>
      call<{ id: string; amount: number }>('POST', `/transfers/${encodeURIComponent(transferId)}/reversals`, { amount: amountPaise }),
  };
}

// ── Mock gateway (PAYMENTS_MODE=mock) ──────────────────────────
// No money moves: an order is "paid" as soon as the app confirms it, and refunds settle at once.

const mockPayments = new Map<string, GatewayPayment>();
const mockOrders = new Map<string, GatewayOrder>();

function mockGateway(): PaymentGateway {
  const id = (prefix: string) => `${prefix}_mock${randomBytes(7).toString('hex')}`;
  return {
    name: 'mock',
    keyId: 'mock',
    createOrder: async ({ amountPaise }) => {
      const order = { id: id('order'), amount: amountPaise, currency: 'INR', status: 'created' };
      mockOrders.set(order.id, order);
      return order;
    },
    fetchPayment: async (paymentId) => {
      const known = mockPayments.get(paymentId);
      if (known) return known;
      throw ApiError.badRequest("We couldn't find this payment.");
    },
    fetchOrderPayments: async (orderId) => [...mockPayments.values()].filter((p) => p.order_id === orderId),
    refund: async (paymentId, { amountPaise }) => ({ id: id('rfnd'), payment_id: paymentId, amount: amountPaise, status: 'processed' }),
    // Linked accounts are active at once, and transfers process at once.
    createLinkedAccount: async () => ({ accountId: id('acc'), productId: id('acc_prd'), activationStatus: 'activated', requirements: [] }),
    fetchRouteProduct: async (accountId, productId) => ({ accountId, productId, activationStatus: 'activated', requirements: [] }),
    updateSettlementAccount: async (accountId, productId) => ({ accountId, productId, activationStatus: 'activated', requirements: [] }),
    createTransfer: async (_paymentId, { account, amountPaise, onHoldUntil }) => ({
      id: id('trf'),
      recipient: account,
      amount: amountPaise,
      status: 'processed',
      on_hold: onHoldUntil !== null,
      on_hold_until: onHoldUntil,
    }),
    releaseTransfer: async (transferId) => ({ id: transferId, recipient: '', amount: 0, status: 'processed', on_hold: false }),
    reverseTransfer: async (_transferId, amountPaise) => ({ id: id('rvrsl'), amount: amountPaise }),
  };
}

/** Mock only: what the app's "payment succeeded" means without a gateway. */
export function mockCapture(orderId: string): GatewayPayment {
  const order = mockOrders.get(orderId);
  const payment: GatewayPayment = {
    id: `pay_mock${randomBytes(7).toString('hex')}`,
    order_id: orderId,
    amount: order?.amount ?? 0,
    currency: 'INR',
    status: 'captured',
    method: 'upi',
  };
  mockPayments.set(payment.id, payment);
  return payment;
}

let gateway: PaymentGateway | undefined;
export function paymentGateway(): PaymentGateway {
  gateway ??= env.PAYMENTS_MODE === 'razorpay' ? razorpayGateway() : mockGateway();
  return gateway;
}
