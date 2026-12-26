import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { assertWebhookUrlAllowed, eventEnvelopeOf, pingEnvelopeOf } from '@cloudforge/application';
import { AppError, NOOP_TELEMETRY } from '@cloudforge/core';
import type { Clock, Logger, Telemetry } from '@cloudforge/core';
import { appendAudit } from '@cloudforge/db';
import type { Db, DeliveryResult, DueDeliveryRef, WebhookSubscriptionRow } from '@cloudforge/db';
import { signWebhook } from './sign.js';

/** The failure count at which a subscription is disabled (EVENTS.md section 6). */
export const AUTO_DISABLE_FAILURES = 50;
/** An attempt that has no result after this long is claimable again (the lease; QUEUE_AND_WORKER section 11 differs). */
export const LEASE_MS = 60_000;
export const SEND_TIMEOUT_MS = 10_000;
export const RESPONSE_BODY_CAP = 4096;
const CLAIM_BATCH = 20;
const CONCURRENCY = 5;

/** The stored error texts. Nothing else is ever written to `last_error`. */
export const DELIVERY_ERRORS = {
  timeout: 'timeout',
  connection: 'connection failed',
  address: 'address not allowed',
  redirect: 'redirects are not followed',
  gone: 'event no longer available',
  other: 'delivery error',
} as const;
const httpError = (status: number): string => `HTTP ${String(status)}`;

/** Delays after the 1st to the 7th failed attempt (EVENTS.md section 6). The 8th failure abandons. */
const DELAYS_MS = [30_000, 120_000, 600_000, 1_800_000, 3_600_000, 10_800_000, 21_600_000] as const;

/**
 * The wait before the next attempt, given `failed` failed attempts so far. `failed` 1 to 7 gives the schedule value
 * with a jitter of plus or minus 20 percent; 8 or more gives null (abandon). EVENTS.md also lists a 12 h delay; with
 * 8 attempts in total it is never used.
 */
export function nextDeliveryDelay(failed: number, random: () => number): number | null {
  if (!Number.isInteger(failed) || failed < 1 || failed > DELAYS_MS.length) return null;
  const base = DELAYS_MS[failed - 1] ?? 0;
  return Math.round(base * (0.8 + 0.4 * random()));
}

export type DeliverDeps = {
  db: Db;
  clock: Clock;
  logger: Logger;
  random: () => number;
  /** Opens a sealed subscription secret. */
  open(sealed: Buffer): string;
  allowLocalhost: boolean;
  /** `webhook.deliver` spans and `cf_webhook_deliveries_total`. Optional. */
  telemetry?: Telemetry;
  /** Tests inject a resolver (for DNS rebinding); production uses the system resolver. */
  resolve?: (host: string) => Promise<string[]>;
  sendTimeoutMs?: number;
};

type SendOutcome = { kind: 'response'; status: number } | { kind: 'timeout' } | { kind: 'error' };

/** A `lookup` that always answers with the address that was checked, so DNS cannot change between check and connect. */
export function pinnedLookup(address: string, family: 4 | 6): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all === true) {
      (callback as unknown as (err: null, all: { address: string; family: number }[]) => void)(null, [
        { address, family },
      ]);
    } else {
      callback(null, address, family);
    }
  };
}

/**
 * One POST. The connection goes to the checked address; the host name stays in `Host` and in the TLS server name. No
 * redirect is followed. The 10 s limit covers connect, headers and the body read together. At most 4 KiB of the answer
 * are read, then the request is destroyed.
 */
function send(opts: {
  url: URL;
  address: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}): Promise<SendOutcome> {
  return new Promise((resolve) => {
    const family = opts.address.includes(':') ? 6 : 4;
    const hostname = opts.url.hostname.replace(/^\[|\]$/g, '');
    const secure = opts.url.protocol === 'https:';
    let settled = false;
    let status: number | null = null;
    let req: http.ClientRequest | undefined;
    const finish = (outcome: SendOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req?.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      finish(status === null ? { kind: 'timeout' } : { kind: 'response', status });
    }, opts.timeoutMs);
    try {
      req = (secure ? https : http).request(
        {
          host: hostname,
          port: opts.url.port === '' ? (secure ? 443 : 80) : Number(opts.url.port),
          path: `${opts.url.pathname}${opts.url.search}`,
          method: 'POST',
          agent: false,
          lookup: pinnedLookup(opts.address, family),
          headers: {
            ...opts.headers,
            Host: opts.url.host,
            'Content-Length': String(Buffer.byteLength(opts.body)),
          },
        },
        (res) => {
          status = res.statusCode ?? 0;
          let received = 0;
          res.on('data', (chunk: Buffer) => {
            received += chunk.length;
            if (received >= RESPONSE_BODY_CAP) finish({ kind: 'response', status: status ?? 0 });
          });
          res.on('end', () => {
            finish({ kind: 'response', status: status ?? 0 });
          });
          res.on('error', () => {
            finish({ kind: 'response', status: status ?? 0 });
          });
          res.on('close', () => {
            finish({ kind: 'response', status: status ?? 0 });
          });
        },
      );
    } catch {
      finish({ kind: 'error' });
      return;
    }
    req.on('error', () => {
      finish(status === null ? { kind: 'error' } : { kind: 'response', status });
    });
    req.end(opts.body);
  });
}

type Attempt = { ok: true; status: number } | { ok: false; error: string; status: number | null };

async function attemptSend(
  deps: DeliverDeps,
  sub: WebhookSubscriptionRow,
  d: DueDeliveryRef,
  body: string,
  type: string,
): Promise<Attempt> {
  let target: { url: URL; addresses: string[] };
  try {
    // Checked again on every attempt: DNS may have moved the host since the subscription was created.
    target = await assertWebhookUrlAllowed(sub.url, {
      allowLocalhost: deps.allowLocalhost,
      ...(deps.resolve === undefined ? {} : { resolve: deps.resolve }),
    });
  } catch (err) {
    if (err instanceof AppError && err.code === 'WEBHOOK_URL_FORBIDDEN') {
      return { ok: false, error: DELIVERY_ERRORS.address, status: null };
    }
    return { ok: false, error: DELIVERY_ERRORS.other, status: null };
  }
  const address = target.addresses[0];
  if (address === undefined) return { ok: false, error: DELIVERY_ERRORS.address, status: null };
  const secret = deps.open(Buffer.from(sub.secretCiphertext));
  const signature = signWebhook(secret, body, Math.floor(deps.clock.now().getTime() / 1000));
  const outcome = await send({
    url: target.url,
    address,
    body,
    timeoutMs: deps.sendTimeoutMs ?? SEND_TIMEOUT_MS,
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'CloudForge-Webhooks/1',
      'CloudForge-Event-Id': d.eventId,
      'CloudForge-Event-Type': type,
      'CloudForge-Delivery-Id': d.id,
      'CloudForge-Signature': signature,
    },
  });
  if (outcome.kind === 'timeout') return { ok: false, error: DELIVERY_ERRORS.timeout, status: null };
  if (outcome.kind === 'error') return { ok: false, error: DELIVERY_ERRORS.connection, status: null };
  if (outcome.status >= 200 && outcome.status < 300) return { ok: true, status: outcome.status };
  if (outcome.status >= 300 && outcome.status < 400) {
    return { ok: false, error: DELIVERY_ERRORS.redirect, status: outcome.status };
  }
  return { ok: false, error: httpError(outcome.status), status: outcome.status };
}

/**
 * Sends one claimed delivery and records the result. The result applies only while this worker still holds the lease
 * (`claimedUntil`), and the counter and the audit row are written in the same transaction as the result.
 */
export async function deliverOne(deps: DeliverDeps, d: DueDeliveryRef, claimedUntil: Date): Promise<void> {
  const { db, clock } = deps;
  const org = db.forOrg(d.organizationId);
  const sub = await org.webhooks.get(d.subscriptionId);
  if (sub?.status !== 'active') return; // deleted or disabled since the claim; the lease runs out by itself

  let body: string;
  let type: string;
  if (d.eventSeq === 0n) {
    type = 'cloudforge.ping';
    body = JSON.stringify(
      pingEnvelopeOf({
        organizationId: d.organizationId,
        subscriptionId: d.subscriptionId,
        eventId: d.eventId,
        createdAt: d.createdAt,
      }),
    );
  } else {
    const event = await org.domainEvents.getBySeq(d.eventSeq);
    if (event === null) {
      // The event was purged by retention: nothing is left to send. This is not a failure of the receiver.
      await org.webhooks.recordResult(d.id, claimedUntil, {
        status: 'abandoned',
        nextAttemptAt: null,
        lastStatusCode: null,
        lastError: DELIVERY_ERRORS.gone,
        deliveredAt: null,
        countsAsAttempt: false,
      });
      return;
    }
    type = event.type;
    body = JSON.stringify(eventEnvelopeOf(event));
  }

  const telemetry = deps.telemetry ?? NOOP_TELEMETRY;
  let attempt: Attempt;
  try {
    attempt = await telemetry.withSpan('webhook.deliver', { 'cf.webhook.event_type': type }, () =>
      attemptSend(deps, sub, d, body, type),
    );
  } catch {
    attempt = { ok: false, error: DELIVERY_ERRORS.other, status: null };
  }

  const now = clock.now();
  const result: DeliveryResult = attempt.ok
    ? {
        status: 'succeeded',
        nextAttemptAt: null,
        lastStatusCode: attempt.status,
        lastError: null,
        deliveredAt: now,
        countsAsAttempt: true,
      }
    : (() => {
        const delay = nextDeliveryDelay(d.attemptCount + 1, deps.random);
        return {
          status: delay === null ? ('abandoned' as const) : ('retrying' as const),
          nextAttemptAt: delay === null ? null : new Date(now.getTime() + delay),
          lastStatusCode: attempt.status,
          lastError: attempt.error,
          deliveredAt: null,
          countsAsAttempt: true,
        };
      })();

  await db.withTransaction(async (tx) => {
    const scoped = tx.forOrg(d.organizationId);
    if (!(await scoped.webhooks.recordResult(d.id, claimedUntil, result))) return; // the lease was lost
    telemetry.record('cf_webhook_deliveries_total', 1, { outcome: result.status });
    if (attempt.ok) {
      await scoped.webhooks.recordSuccess(d.subscriptionId);
      return;
    }
    const outcome = await scoped.webhooks.recordFailure(d.subscriptionId, AUTO_DISABLE_FAILURES, now);
    if (outcome?.disabledNow === true) {
      await appendAudit(tx, {
        organizationId: d.organizationId,
        actor: { type: 'system', id: null },
        action: 'webhook.disabled',
        target: { kind: 'webhook_subscription', id: d.subscriptionId },
        outcome: 'success',
        metadata: { subscriptionId: d.subscriptionId },
      });
      deps.logger.warn({ subscriptionId: d.subscriptionId }, 'webhook subscription disabled');
    }
  });
  deps.logger.info(
    { deliveryId: d.id, subscriptionId: d.subscriptionId, status: result.status },
    'webhook delivery attempt',
  );
}

/**
 * One delivery pass: claims up to 20 due deliveries of active subscriptions (oldest first, `SKIP LOCKED`), leases them
 * for 60 s in the same short transaction, then sends up to 5 at a time outside any transaction. "Due" is judged with the
 * injected clock, never the database's.
 */
export async function runDeliveries(deps: DeliverDeps): Promise<{ claimed: number }> {
  const now = deps.clock.now();
  const claimedUntil = new Date(now.getTime() + LEASE_MS);
  const claimed = await deps.db.withTransaction(async (tx) => {
    const due = await tx.global.webhookDispatch.dueDeliveries(now, CLAIM_BATCH);
    const leased: DueDeliveryRef[] = [];
    for (const d of due) {
      if (await tx.forOrg(d.organizationId).webhooks.lease(d.id, claimedUntil)) leased.push(d);
    }
    return leased;
  });
  const queue = [...claimed];
  const worker = async (): Promise<void> => {
    for (let d = queue.shift(); d !== undefined; d = queue.shift()) {
      try {
        await deliverOne(deps, d, claimedUntil);
      } catch (err) {
        deps.logger.warn(
          { deliveryId: d.id, err: err instanceof Error ? err.name : 'error' },
          'webhook delivery failed to record',
        );
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, claimed.length) }, worker));
  return { claimed: claimed.length };
}
