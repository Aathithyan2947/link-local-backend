import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(4000),
  API_PREFIX: z.string().default('/api/v1'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  JWT_ACCESS_SECRET: z.string().min(1),
  JWT_REFRESH_SECRET: z.string().min(1),
  JWT_ACCESS_EXPIRES_IN: z.string().default('15m'),
  JWT_REFRESH_EXPIRES_IN: z.string().default('30d'),
  CORS_ORIGINS: z.string().default('*'),
  // Photos are shrunk to 1600 px when stored; the limit is for what arrives (a full-size PNG).
  MAX_UPLOAD_MB: z.coerce.number().default(20),
  CLOUDINARY_CLOUD_NAME: z.string().min(1, 'CLOUDINARY_CLOUD_NAME is required'),
  CLOUDINARY_API_KEY: z.string().min(1, 'CLOUDINARY_API_KEY is required'),
  CLOUDINARY_API_SECRET: z.string().min(1, 'CLOUDINARY_API_SECRET is required'),
  // Google Maps server key, used for reverse geocoding and place search (needs the
  // Geocoding API and Places API (New) enabled). Deliberately optional:
  // without it /geo/reverse serves cache-only rather than the whole API refusing
  // to boot, so a missing key degrades one feature instead of the deployment.
  GOOGLE_MAPS_SERVER_KEY: z.string().optional(),
  // Hard ceiling on billed geocoding calls per day. Past it the endpoint serves
  // cache only, so a runaway client or a leaked key cannot run up an open bill.
  GEO_DAILY_LIMIT: z.coerce.number().default(2000),
  // Same idea for Places (address search): autocomplete + details calls per day.
  GEO_PLACES_DAILY_LIMIT: z.coerce.number().default(5000),
  // Biases geocoding results to a country. India-only for now.
  GEO_REGION: z.string().default('in'),
  // Set to "true" to return the OTP in the API response even in production
  // (for device testing against a hosted backend before SMS/email is wired up).
  EXPOSE_OTP: z.string().optional(),
  // Payments: "mock" (no money moves; local, tests and the current tester builds) or "razorpay".
  PAYMENTS_MODE: z.enum(['mock', 'razorpay']).default('mock'),
  // Razorpay API keys (test or live) and the webhook secret set in the Razorpay dashboard.
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  // Only changed by tests (a fake Razorpay).
  RAZORPAY_API_BASE: z.string().url().default('https://api.razorpay.com/v1'),
  // Payouts to providers, hosts and group owners: "off" (shares are only recorded) or "route"
  // (Razorpay Route linked accounts and transfers; Razorpay has to enable Route on the account).
  PAYOUTS_MODE: z.enum(['off', 'route']).default('off'),
  // LinkLocal's cut of each payee's share, in percent, on top of the order platform fee.
  PAYOUT_COMMISSION_PERCENT: z.coerce.number().min(0).max(50).default(0),
  // GitHub token that may trigger the website repo's workflows (fine-grained, Contents: read and
  // write on that repo only), so publishing a blog post rebuilds linklocal.in. Unset = manual
  // deploys; "unset" is the placeholder AWS keeps until one is stored.
  GITHUB_DISPATCH_TOKEN: z
    .string()
    .optional()
    .transform((v) => (v && v !== 'unset' ? v : undefined)),
  WEBSITE_REPO: z.string().default('Aathithyan2947/link-local-web'),
  // Only changed by tests (a fake GitHub).
  GITHUB_API_BASE: z.string().url().default('https://api.github.com'),
  // App email (codes for sign-in, password reset, email change): "log" writes them to the server
  // log (local, tests); "ses" sends them with Amazon SES using the server's AWS role.
  EMAIL_MODE: z.enum(['log', 'ses']).default('log'),
  EMAIL_FROM: z.string().default('LinkLocal <no-reply@linklocal.in>'),
  EMAIL_REPLY_TO: z.string().default('support@linklocal.in'),
  SES_REGION: z.string().default('ap-south-1'),
  SES_CONFIGURATION_SET: z.string().optional(),
  // Where uploads go: "cloudinary" (local, Render) or "s3" (AWS: MEDIA_BUCKET, served straight
  // from MEDIA_PUBLIC_BASE_URL; private files such as address proofs through signed API links).
  MEDIA_STORAGE: z.enum(['cloudinary', 's3']).default('cloudinary'),
  MEDIA_BUCKET: z.string().optional(),
  MEDIA_REGION: z.string().default('ap-south-1'),
  MEDIA_PUBLIC_BASE_URL: z.string().url().optional(),
  // This API's public address, for links it hands out (signed private-file links).
  API_PUBLIC_URL: z.string().url().default('http://localhost:4000/api/v1'),
  // Video posters are cut with ffmpeg; without it a video just has no poster.
  FFMPEG_PATH: z.string().default('ffmpeg'),
  // Push notifications (Firebase Cloud Messaging). FCM_CREDENTIALS is the Google credential
  // config as JSON: on AWS a keyless workload-identity config that trusts the API's task role (no
  // secrets in it); a service-account key also works. Unset = no push (in-app inbox only).
  FCM_CREDENTIALS: z.string().optional(),
  FCM_PROJECT_ID: z.string().default('linklocal-3760c'),
  // Only changed by tests (a fake FCM).
  FCM_API_BASE: z.string().url().default('https://fcm.googleapis.com'),
});

const parsed = envSchema.safeParse(process.env);

if (
  parsed.success &&
  parsed.data.PAYMENTS_MODE === 'razorpay' &&
  !(parsed.data.RAZORPAY_KEY_ID && parsed.data.RAZORPAY_KEY_SECRET && parsed.data.RAZORPAY_WEBHOOK_SECRET)
) {
  // eslint-disable-next-line no-console
  console.error('❌ PAYMENTS_MODE=razorpay needs RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET');
  process.exit(1);
}

if (
  parsed.success &&
  parsed.data.MEDIA_STORAGE === 's3' &&
  !(parsed.data.MEDIA_BUCKET && parsed.data.MEDIA_PUBLIC_BASE_URL)
) {
  // eslint-disable-next-line no-console
  console.error('❌ MEDIA_STORAGE=s3 needs MEDIA_BUCKET and MEDIA_PUBLIC_BASE_URL');
  process.exit(1);
}

if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error('❌ Invalid environment variables:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = {
  ...parsed.data,
  isProd: parsed.data.NODE_ENV === 'production',
  isDev: parsed.data.NODE_ENV === 'development',
  exposeOtp: parsed.data.EXPOSE_OTP === 'true',
  corsOrigins:
    parsed.data.CORS_ORIGINS === '*'
      ? '*'
      : parsed.data.CORS_ORIGINS.split(',').map((o) => o.trim()),
};
