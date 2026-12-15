// One reconciliation pass (the server runs one every 10 minutes when PAYMENTS_MODE=razorpay).
// Usage: npx tsx scripts/reconcile-payments.ts [minutesAhead]  (minutesAhead: tests only)
import { reconcilePayments } from '../src/modules/payments/payments.service.js';
import { reconcilePayouts } from '../src/modules/payouts/payouts.service.js';

const ahead = Number(process.argv[2] ?? 0);
const now = new Date(Date.now() + ahead * 60 * 1000);
const result = await reconcilePayments(now);
const payouts = await reconcilePayouts(now);
console.log(JSON.stringify({ ...result, payouts }));
process.exit(0);
