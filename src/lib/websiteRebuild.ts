import { env } from '../config/env.js';
import { logger } from './logger.js';

/** Changes this close together go out as one rebuild. */
const BATCH_MS = 15_000;

let timer: NodeJS.Timeout | undefined;
let reasons: string[] = [];

/** Whether blog changes reach linklocal.in on their own (a GitHub token is configured). */
export function websiteRebuildEnabled(): boolean {
  return !!env.GITHUB_DISPATCH_TOKEN;
}

/**
 * Asks the website repo to rebuild and redeploy linklocal.in (its "Deploy to AWS" workflow
 * listens for the repository_dispatch event "publish"), so blog changes go live without a manual
 * deploy. Calls within a few seconds are sent once. Returns whether a rebuild was queued; never
 * throws.
 */
export function requestWebsiteRebuild(reason: string): boolean {
  if (!websiteRebuildEnabled()) return false;
  reasons.push(reason);
  if (!timer) {
    timer = setTimeout(() => void send(), BATCH_MS);
    timer.unref();
  }
  return true;
}

async function send() {
  const why = reasons.join('; ').slice(0, 300);
  reasons = [];
  timer = undefined;
  try {
    const res = await fetch(`${env.GITHUB_API_BASE}/repos/${env.WEBSITE_REPO}/dispatches`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ event_type: 'publish', client_payload: { reason: why } }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 204) logger.info({ why }, 'website rebuild requested');
    else logger.error({ status: res.status, body: (await res.text()).slice(0, 300), why }, 'website rebuild request failed');
  } catch (err) {
    logger.error({ err, why }, 'website rebuild request failed');
  }
}
