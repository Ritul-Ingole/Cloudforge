import type { Client, EventCursorRow } from '../../types.js';

/** Named positions in `domain_events` (outbox relay, webhook dispatcher). */
export function eventCursorsRepository(c: Client) {
  return {
    get(name: string): Promise<EventCursorRow | null> {
      return c.eventCursor.findUnique({ where: { name } });
    },
    /** Moves the cursor forward only; a smaller `seq` leaves it unchanged. Returns the stored position. */
    async advance(name: string, seq: bigint): Promise<bigint> {
      const rows = await c.$queryRaw<{ last_seq: bigint }[]>`
        INSERT INTO event_cursors (name, last_seq, updated_at)
        VALUES (${name}, ${seq}, now())
        ON CONFLICT (name) DO UPDATE
          SET last_seq = GREATEST(event_cursors.last_seq, EXCLUDED.last_seq), updated_at = now()
        RETURNING last_seq`;
      return rows[0]?.last_seq ?? seq;
    },
  };
}

export type EventCursorsRepository = ReturnType<typeof eventCursorsRepository>;
