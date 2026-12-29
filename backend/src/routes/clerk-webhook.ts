/**
 * Clerk's signed session-end webhook. Mounted at the root of the API (app.ts), outside /api:
 * the Svix signature authenticates the delivery, so there is no Clerk user authentication.
 */
import crypto from 'crypto';
import express, { type NextFunction, type Request, type Response, Router } from 'express';
import { Webhook } from 'svix';
import { z } from 'zod';
import { logger } from '../lib/logger';
import { clearEndedSessionTokensAsWorker } from '../services/user-settings';

export const CLERK_WEBHOOK_PATH = '/webhooks/clerk';

const SESSION_END_EVENTS = new Set(['session.ended', 'session.removed', 'session.revoked']);

/** Optional: without it the server still starts and the webhook refuses every delivery. */
export const clerkWebhookEnvSchema = z.object({
  CLERK_WEBHOOK_SIGNING_SECRET: z
    .string()
    .optional()
    .refine(value => {
      if (!value) return true;
      return value.startsWith('whsec_') && Buffer.from(value.slice('whsec_'.length), 'base64').length > 0;
    }),
});

const eventSchema = z.object({ type: z.string(), data: z.unknown().optional() });
const sessionEndSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(128)
    .refine(id => !/[\s\p{Cc}]/u.test(id)),
});

function configuredWebhook(): Webhook | null {
  const parsed = clerkWebhookEnvSchema.safeParse(process.env);
  const secret = parsed.success ? parsed.data.CLERK_WEBHOOK_SIGNING_SECRET : undefined;
  if (!secret) return null;
  try {
    return new Webhook(secret);
  } catch {
    return null;
  }
}

/** Startup: an unconfigured webhook disables this route only; the pre-send session check remains. */
export function warnIfClerkWebhookUnavailable(): void {
  if (!configuredWebhook()) {
    logger.warn(
      '[ClerkWebhook] CLERK_WEBHOOK_SIGNING_SECRET is unset or invalid; POST /webhooks/clerk will refuse deliveries',
    );
  }
}

// Svix accepts a delivery up to 5 minutes before or after its timestamp. Keep verified deliveries a little longer.
// In memory only: after a restart, or on another process, a repeated delivery is still harmless because clearing is
// conditional on the ended session. Only hashes are kept.
const DELIVERY_TTL_MS = 15 * 60_000;
const MAX_DELIVERIES = 10_000;
const deliveries = new Map<string, { expires: number; done: Promise<number> }>();

function pruneDeliveries(now: number): void {
  for (const [key, entry] of deliveries) {
    if (entry.expires > now && deliveries.size < MAX_DELIVERIES) break;
    deliveries.delete(key);
  }
}

/** Tests: forget processed deliveries. */
export function resetClerkWebhookDeliveries(): void {
  deliveries.clear();
}

function requireConfigured(req: Request, res: Response, next: NextFunction): void {
  if (!configuredWebhook()) {
    res.status(503).json({ success: false, error: { message: 'Webhook not configured' } });
    return;
  }
  next();
}

/**
 * Runs before the API's JSON parser. The signature covers the exact bytes sent; compressed bodies stay refused,
 * as for every other route (middleware/body-parsing.ts).
 */
export const clerkWebhookBody = [requireConfigured, express.raw({ type: () => true, limit: '256kb', inflate: false })];

async function receive(req: Request, res: Response): Promise<void> {
  const webhook = configuredWebhook();
  if (!webhook) {
    res.status(503).json({ success: false, error: { message: 'Webhook not configured' } });
    return;
  }
  const id = req.headers['svix-id'];
  const timestamp = req.headers['svix-timestamp'];
  const signature = req.headers['svix-signature'];
  if (
    !Buffer.isBuffer(req.body) ||
    typeof id !== 'string' ||
    !id ||
    typeof timestamp !== 'string' ||
    !timestamp ||
    typeof signature !== 'string' ||
    !signature
  ) {
    res.status(400).json({ success: false, error: { message: 'Invalid webhook' } });
    return;
  }

  let verified: unknown;
  try {
    verified = webhook.verify(req.body.toString('utf8'), {
      'svix-id': id,
      'svix-timestamp': timestamp,
      'svix-signature': signature,
    });
  } catch {
    // The error can quote the body or the headers: log nothing from it.
    res.status(400).json({ success: false, error: { message: 'Invalid webhook' } });
    return;
  }

  const event = eventSchema.safeParse(verified);
  if (!event.success) {
    res.status(400).json({ success: false, error: { message: 'Invalid webhook event' } });
    return;
  }
  if (!SESSION_END_EVENTS.has(event.data.type)) {
    res.status(200).json({ received: true });
    return;
  }
  // All three events carry the Session object; its id is the sid stored with the push token.
  const session = sessionEndSchema.safeParse(event.data.data);
  if (!session.success) {
    res.status(400).json({ success: false, error: { message: 'Invalid webhook event' } });
    return;
  }

  const key = crypto.createHash('sha256').update(id).digest('hex');
  const now = Date.now();
  try {
    const previous = deliveries.get(key);
    if (previous && previous.expires > now) {
      await previous.done;
      res.status(200).json({ received: true });
      return;
    }
    deliveries.delete(key);
    pruneDeliveries(now);
    const done = clearEndedSessionTokensAsWorker(session.data.id);
    deliveries.set(key, { expires: now + DELIVERY_TTL_MS, done });
    let cleared: number;
    try {
      cleared = await done;
    } catch (error) {
      // Not remembered: Clerk retries a failed delivery with the same svix-id.
      if (deliveries.get(key)?.done === done) deliveries.delete(key);
      throw error;
    }
    logger.info('[ClerkWebhook] ended session processed', { type: event.data.type, cleared });
    res.status(200).json({ received: true });
  } catch {
    // Database errors can quote the token and the session id: never pass them to logs or Sentry.
    logger.error('[ClerkWebhook] could not clear push tokens for an ended session');
    res.status(500).json({ success: false, error: { message: 'Webhook processing failed' } });
  }
}

const router = Router();
router.post('/', (req, res) => {
  void receive(req, res);
});

export default router;
