import type { Clock, Logger } from '@cloudforge/core';
import type { Db } from '@cloudforge/db';

/** The row of `event_cursors` that holds the dispatcher's position in `domain_events`. */
export const FANOUT_CURSOR = 'webhook-dispatch';

const BATCH = 500;

export type FanoutDeps = { db: Db; clock: Clock; logger: Logger };

const wants = (types: string[], type: string): boolean => types.includes('*') || types.includes(type);

/**
 * One fan-out pass (EVENTS.md section 6). It reads the events after the cursor, and the events of the 60 seconds before
 * the cursor event (a lower sequence can commit late), and inserts one pending delivery per matching active subscription.
 * An event is delivered only to subscriptions of its own organization, and only when it happened at or after the
 * subscription was created. Inserts skip a pair that exists, so a repeated pass creates nothing new. Reads cross
 * organizations; every insert goes through `forOrg`.
 *
 * Without a cursor the pass starts at sequence 0. If the cursor event is gone, only newer events are read.
 */
export async function runFanout(deps: FanoutDeps): Promise<{ events: number; created: number }> {
  const { db } = deps;
  const cursor = await db.global.eventCursors.get(FANOUT_CURSOR);
  const lastSeq = cursor?.lastSeq ?? 0n;
  const anchor = lastSeq > 0n ? await db.global.webhookDispatch.occurredAtOf(lastSeq) : null;
  const events = await db.global.webhookDispatch.eventsForFanout({ afterSeq: lastSeq, anchor, take: BATCH });
  if (events.length === 0) return { events: 0, created: 0 };

  const subscriptions = await db.global.webhookDispatch.activeSubscriptions();
  const now = deps.clock.now();
  const byOrg = new Map<
    string,
    { subscriptionId: string; eventId: string; eventSeq: bigint; nextAttemptAt: Date }[]
  >();
  for (const event of events) {
    for (const sub of subscriptions) {
      if (sub.organizationId !== event.organizationId) continue;
      if (!wants(sub.eventTypes, event.type)) continue;
      if (event.occurredAt < sub.createdAt) continue;
      const rows = byOrg.get(sub.organizationId) ?? [];
      rows.push({ subscriptionId: sub.id, eventId: event.id, eventSeq: event.seq, nextAttemptAt: now });
      byOrg.set(sub.organizationId, rows);
    }
  }
  let created = 0;
  for (const [organizationId, rows] of byOrg) {
    created += await db.forOrg(organizationId).webhooks.createDeliveries(rows);
  }
  const newest = events.reduce((max, e) => (e.seq > max ? e.seq : max), lastSeq);
  if (newest > lastSeq) await db.global.eventCursors.advance(FANOUT_CURSOR, newest);
  return { events: events.length, created };
}
