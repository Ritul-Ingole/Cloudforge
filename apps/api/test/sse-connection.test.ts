import type { EventEnvelope } from '@cloudforge/contracts';
import { createLogger } from '@cloudforge/core';
import type { Db } from '@cloudforge/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PING_FRAME,
  RESYNC_FRAME,
  RETRY_FRAME,
  createSseConnection,
  eventFrame,
} from '../src/sse/connection.js';
import type { SseSink } from '../src/sse/connection.js';
import { createSseHub } from '../src/sse/hub.js';
import { parseLastEventId } from '../src/sse/replay.js';

const ORG = '018f0000-0000-7000-8000-0000000000a1';
const OTHER_ORG = '018f0000-0000-7000-8000-0000000000b2';
const ENV_A = '018f0000-0000-7000-8000-0000000000e1';
const ENV_B = '018f0000-0000-7000-8000-0000000000e2';

function envelope(sequence: number, o: { org?: string; env?: string | null } = {}): EventEnvelope {
  return {
    id: `018f0000-0000-7000-8000-${String(sequence).padStart(12, '0')}`,
    type: 'environment.deleted',
    schemaVersion: 1,
    source: 'cloudforge',
    organizationId: o.org ?? ORG,
    sequence,
    subject: { kind: 'environment', id: ENV_A },
    environmentId: o.env === undefined ? ENV_A : o.env,
    correlationId: null,
    causationId: null,
    occurredAt: '2027-01-01T00:00:00.000Z',
    data: { environmentId: ENV_A },
  };
}

/** A response that records what was written and can pretend its buffer is full. */
function fakeSink() {
  const state = {
    written: [] as string[],
    head: null as { status: number; headers: Record<string, string> } | null,
    ended: 0,
    destroyed: 0,
    buffered: 0,
  };
  const listeners: Record<string, (() => void)[]> = {};
  const sink: SseSink = {
    writeHead: (status, headers) => {
      state.head = { status, headers };
    },
    flushHeaders: () => undefined,
    write: (chunk) => {
      state.written.push(chunk);
      return true;
    },
    end: () => {
      state.ended += 1;
    },
    destroy: () => {
      state.destroyed += 1;
    },
    get writableLength() {
      return state.buffered;
    },
    once: (event, listener) => {
      (listeners[event] ??= []).push(listener);
    },
  };
  return {
    sink,
    state,
    emit: (event: string) => {
      for (const l of listeners[event] ?? []) l();
    },
  };
}

const init = (
  sink: SseSink,
  o: { env?: string | null; heartbeatMs?: number; maxBufferBytes?: number } = {},
) => ({
  sink,
  organizationId: ORG,
  principalKey: 'user:1',
  environmentId: o.env ?? null,
  heartbeatMs: o.heartbeatMs ?? 15_000,
  maxBufferBytes: o.maxBufferBytes ?? 1024 * 1024,
});

describe('SSE frames (API section 10)', () => {
  it('T-EVT-02: opens with the documented headers and retry: 3000', () => {
    const f = fakeSink();
    createSseConnection(init(f.sink)).open();
    expect(f.state.head).toEqual({
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
    expect(f.state.written).toEqual([RETRY_FRAME]);
    expect(RETRY_FRAME).toBe('retry: 3000\n\n');
  });

  it('T-EVT-02: an event is id, event and data, then a blank line', () => {
    const e = envelope(7);
    expect(eventFrame(e)).toBe(`id: 7\nevent: environment.deleted\ndata: ${JSON.stringify(e)}\n\n`);
    expect(RESYNC_FRAME).toBe('event: resync\ndata: {}\n\n');
  });

  describe('heartbeat', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('T-EVT-02: sends ": ping" every 15 seconds and stops after close', () => {
      const f = fakeSink();
      const conn = createSseConnection(init(f.sink));
      conn.open();
      vi.advanceTimersByTime(14_999);
      expect(f.state.written.filter((w) => w === PING_FRAME)).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(f.state.written.filter((w) => w === PING_FRAME)).toHaveLength(1);
      vi.advanceTimersByTime(30_000);
      expect(f.state.written.filter((w) => w === PING_FRAME)).toHaveLength(3);
      conn.close();
      vi.advanceTimersByTime(60_000);
      expect(f.state.written.filter((w) => w === PING_FRAME)).toHaveLength(3);
      expect(PING_FRAME).toBe(': ping\n\n');
    });
  });
});

describe('connection delivery', () => {
  const ready = (o: Parameters<typeof init>[1] = {}) => {
    const f = fakeSink();
    const conn = createSseConnection(init(f.sink, o));
    conn.open();
    conn.markReady();
    f.state.written.length = 0;
    return { f, conn };
  };

  it('T-SEC-01: only events of the connection organization are written (also when asked directly)', () => {
    const { f, conn } = ready();
    conn.deliver(envelope(1, { org: OTHER_ORG }));
    conn.replay([envelope(2, { org: OTHER_ORG })]);
    conn.deliver(envelope(3));
    expect(f.state.written).toEqual([eventFrame(envelope(3))]);
  });

  it('an environment filter keeps events of that environment only', () => {
    const { f, conn } = ready({ env: ENV_B });
    conn.deliver(envelope(1, { env: ENV_A }));
    conn.deliver(envelope(2, { env: null }));
    conn.deliver(envelope(3, { env: ENV_B }));
    expect(f.state.written).toEqual([eventFrame(envelope(3, { env: ENV_B }))]);
  });

  it('T-EVT-02: dedupes by the set of sent sequences, so a late lower sequence is still delivered', () => {
    const { f, conn } = ready();
    conn.deliver(envelope(11));
    conn.deliver(envelope(10)); // committed after 11
    conn.deliver(envelope(11)); // duplicate
    conn.deliver(envelope(10)); // duplicate
    expect(f.state.written).toEqual([eventFrame(envelope(11)), eventFrame(envelope(10))]);
    expect(conn.highestSent()).toBe(11n);
  });

  it('T-EVT-02: live events during the replay wait, and follow it without repeating replayed ones', () => {
    const f = fakeSink();
    const conn = createSseConnection(init(f.sink));
    conn.open();
    conn.deliver(envelope(5)); // arrives while the replay is loading
    conn.deliver(envelope(6));
    conn.replay([envelope(4), envelope(5)]);
    expect(conn.isReady()).toBe(false);
    conn.markReady();
    expect(f.state.written.slice(1)).toEqual([
      eventFrame(envelope(4)),
      eventFrame(envelope(5)),
      eventFrame(envelope(6)),
    ]);
  });

  it('T-EVT-02: resync is the only frame of a refused replay', () => {
    const { f, conn } = ready();
    conn.resync();
    expect(f.state.written).toEqual([RESYNC_FRAME]);
  });

  it('closes a connection whose write buffer passes the limit (back-pressure)', () => {
    const f = fakeSink();
    const conn = createSseConnection(init(f.sink, { maxBufferBytes: 1000 }));
    conn.open();
    conn.markReady();
    conn.deliver(envelope(1));
    expect(conn.isClosed()).toBe(false);
    f.state.buffered = 1001; // the client does not read
    conn.deliver(envelope(2));
    expect(conn.isClosed()).toBe(true);
    expect(f.state.destroyed).toBe(1);
    conn.deliver(envelope(3)); // nothing more is written
    expect(f.state.written.filter((w) => w.startsWith('id: 3'))).toHaveLength(0);
  });

  it('close runs the listeners once, whatever the reason', () => {
    const f = fakeSink();
    const conn = createSseConnection(init(f.sink));
    const closed = vi.fn();
    conn.onClose(closed);
    conn.open();
    f.emit('close');
    conn.close();
    conn.close('destroy');
    expect(closed).toHaveBeenCalledTimes(1);
    expect(f.state.destroyed).toBe(1);
    expect(f.state.ended).toBe(0);
  });
});

describe('Last-Event-ID', () => {
  it.each([
    ['42', 42n],
    ['1', 1n],
    ['9007199254740991', 9007199254740991n],
  ])('accepts %s', (header, expected) => {
    expect(parseLastEventId(header)).toBe(expected);
  });

  it.each([undefined, '', '0', '-1', '1.5', '1e3', 'abc', ' 5', '5 ', '9007199254740992', '0x10', '007'])(
    'ignores %s',
    (header) => {
      expect(parseLastEventId(header)).toBeNull();
    },
  );
});

describe('hub limits', () => {
  const hub = (o: { maxConnections: number; perUserLimit?: number }) =>
    createSseHub({
      db: {} as Db,
      databaseUrl: 'postgres://unused',
      logger: createLogger({ service: 'script', level: 'silent' }),
      ...o,
    });
  const open = (h: ReturnType<typeof hub>, principalKey: string, org = ORG) => {
    const conn = h.createConnection({
      sink: fakeSink().sink,
      organizationId: org,
      principalKey,
      environmentId: null,
    });
    const release = h.subscribe(conn);
    return { conn, release };
  };

  it('T-EVT-02: a sixth stream of one user is refused with RATE_LIMITED (429), other users are not', () => {
    const h = hub({ maxConnections: 100 });
    for (let i = 0; i < 5; i += 1) open(h, 'user:a');
    expect(() => open(h, 'user:a')).toThrow(expect.objectContaining({ code: 'RATE_LIMITED' }) as Error);
    expect(() => open(h, 'user:b')).not.toThrow();
    expect(h.connectionCount()).toBe(6);
  });

  it('T-EVT-02: the instance limit refuses further streams of every user', () => {
    const h = hub({ maxConnections: 3 });
    open(h, 'user:a');
    open(h, 'user:b');
    open(h, 'key:c');
    expect(() => open(h, 'user:d')).toThrow(expect.objectContaining({ code: 'RATE_LIMITED' }) as Error);
    expect(h.connectionCount()).toBe(3);
  });

  it('releases the slot exactly once, on close or by hand', () => {
    const h = hub({ maxConnections: 100, perUserLimit: 1 });
    const first = open(h, 'user:a');
    expect(() => open(h, 'user:a')).toThrow();
    first.conn.close();
    first.release(); // a second release changes nothing
    first.release();
    expect(h.connectionCount()).toBe(0);
    const again = open(h, 'user:a');
    expect(h.connectionCount()).toBe(1);
    again.release();
    again.release();
    expect(h.connectionCount()).toBe(0);
  });

  it('a refused subscription leaves no trace', () => {
    const h = hub({ maxConnections: 1 });
    open(h, 'user:a');
    expect(() => open(h, 'user:b')).toThrow();
    expect(h.connectionCount()).toBe(1);
  });
});
