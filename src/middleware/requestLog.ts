import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';

/**
 * The path as it's logged: no query string, and any part that could identify someone or something
 * (ids, codes, file names, emails) replaced, so `/api/v1/profiles/42/report?x=y` becomes
 * `/profiles/:id/report`. Only plain lower-case words, as in our own route names, are kept.
 */
export function loggedPath(originalUrl: string): string {
  let path = originalUrl.split('?', 1)[0] ?? '';
  if (path.startsWith(env.API_PREFIX)) path = path.slice(env.API_PREFIX.length) || '/';
  // An article's address names nobody but isn't a route name either.
  if (path.startsWith('/blog-posts/')) return '/blog-posts/:slug';
  return path
    .split('/')
    .slice(0, 8)
    .map((part) => (part === '' || /^[a-z]+(-[a-z]+)*$/.test(part) && part.length <= 30 ? part : /^\d+$/.test(part) ? ':id' : ':x'))
    .join('/');
}

/**
 * One log line per request: route, result and time taken, with nothing about who made it or what
 * they sent. `aborted` means the connection went before our reply was out, which is what a phone
 * losing its signal looks like from here. Without this, production logs couldn't say whether a
 * request had arrived at all (2026-12-22).
 */
export function requestLog(req: Request, res: Response, next: NextFunction) {
  if (req.path === '/health') return next(); // the load balancer asks every few seconds
  const started = performance.now();
  res.once('close', () => {
    logger.info(
      {
        method: req.method,
        path: loggedPath(req.originalUrl),
        status: res.headersSent ? res.statusCode : undefined,
        ms: Math.round(performance.now() - started),
        aborted: res.writableFinished ? undefined : true,
      },
      'request',
    );
  });
  next();
}
