import type { EventEnvelope } from '@cloudforge/contracts';
import type { Db } from '@cloudforge/db';
import { toEventEnvelope } from '../modules/environments/mappers.js';

/** More missed events than this: no partial replay, the client gets `resync`. */
export const REPLAY_CAP = 500;

/**
 * `Last-Event-ID` as a sequence. Anything that is not a positive safe integer is ignored (null), which
 * gives a live stream without replay.
 */
export function parseLastEventId(header: string | undefined): bigint | null {
  if (header === undefined || !/^[1-9]\d*$/.test(header)) return null;
  return Number.isSafeInteger(Number(header)) ? BigInt(header) : null;
}

export type Replay = { kind: 'events'; events: EventEnvelope[] } | { kind: 'resync' };

/**
 * The events a client missed after `lastSeq` (EVENTS section 5): with the anchor event found, every event with
 * a higher sequence plus lower sequences from the 15 s before the anchor; otherwise only higher sequences.
 * The anchor itself is never returned. One more than the cap is read: if it comes back, the answer is `resync`.
 */
export async function loadReplay(
  db: Db,
  input: { organizationId: string; environmentId: string | null; lastSeq: bigint },
): Promise<Replay> {
  const rows = await db
    .forOrg(input.organizationId)
    .domainEvents.replay(input.lastSeq, { environmentId: input.environmentId, take: REPLAY_CAP + 1 });
  if (rows.length > REPLAY_CAP) return { kind: 'resync' };
  return { kind: 'events', events: rows.map(toEventEnvelope) };
}
