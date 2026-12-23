import { createRequire } from 'node:module';
import express, { type RequestHandler } from 'express';
import cors from 'cors';
import compression from 'compression';
import morgan from 'morgan';
import { env } from './config/env.js';

// helmet exposes a callable default at runtime, but its package `exports` map omits
// a `types` condition — under strict NodeNext type resolution (some CI, e.g. Vercel)
// the default import resolves to a non-callable namespace. Require it directly so the
// build is portable across environments.
const nodeRequire = createRequire(import.meta.url);
const helmet = nodeRequire('helmet') as (options?: Record<string, unknown>) => RequestHandler;
import { router as apiRouter } from './routes.js';
import { paymentsWebhook } from './modules/payments/payments.routes.js';
import { errorHandler, notFoundHandler } from './middleware/error.js';
import { requestLog } from './middleware/requestLog.js';
import { useFriendlyZodMessages } from './lib/friendlyZod.js';
import { apiLimiter } from './lib/apiLimit.js';
import { ok } from './utils/http.js';

export function createApp() {
  useFriendlyZodMessages();
  const app = express();
  // One proxy in front (the AWS load balancer, or Render's): take the client IP from its
  // X-Forwarded-For, so rate limits count each user rather than the proxy.
  app.set('trust proxy', 1);

  // First, so it also covers requests refused before they reach a route.
  app.use(env.isDev ? morgan('dev') : requestLog);
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(
    cors({
      origin: env.corsOrigins === '*' ? true : env.corsOrigins,
      credentials: true,
    }),
  );
  app.use(compression());
  // Razorpay signs the exact bytes it sends, so this route reads the raw body (before express.json).
  app.post(`${env.API_PREFIX}/payments/webhook`, express.raw({ type: '*/*', limit: '1mb' }), paymentsWebhook);
  app.use(express.json({ limit: '5mb' }));
  app.use(express.urlencoded({ extended: true }));

  app.use(apiLimiter);

  // Health check
  app.get('/health', (_req, res) => ok(res, { status: 'ok', service: 'link-local-api' }));

  // API
  app.use(env.API_PREFIX, apiRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
