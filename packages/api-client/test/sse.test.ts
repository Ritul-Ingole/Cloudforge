import type { EventEnvelope } from '@cloudforge/contracts';
import { describe, expect, it } from 'vitest';
import { ERROR_WINDOW_MS, RETRY_STREAM_MS, SEEN_EVENTS, createOrgEventSource } from '../src/index.js';
import type { EventSourceLike, OrgEventSourceClock, RealtimeState } from '../src/index.js';

const ORG = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10';
const ENV = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e40';

class FakeEventSource implements EventSourceLike {
  static instances: FakeEventSource[] = [];
  static get open() {
    return FakeEventSource.instances.filter((i) => !i.closed).length;
  }
  readyState = 0;
  closed = false;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  listeners = new Map<string, ((event: MessageEvent<string>) => void)[]>();
  constructor(
    readonly url: string,
    readonly init?: { withCredentials?: boolean },
  ) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  open() {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }
  /** The browser retries by itself: readyState goes back to CONNECTING. */
  error(closedForGood = false) {
    this.readyState = closedForGood ? 2 : 0;
    this.onerror?.(new Event('error'));
  }
  emit(type: string, data: string) {
    for (const l of this.listeners.get(type) ?? []) l({ data } as MessageEvent<string>);
  }
}

function fakeClock() {
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const clock: OrgEventSourceClock = {
    now: () => now,
    setTimeout: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
  };
  return {
    clock,
    pending: () => timers.size,
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at;
        timers.delete(due[0]);
        due[1].callback();
      }
      now = end;
    },
  };
}

function setup(over: { environmentId?: string } = {}) {
  FakeEventSource.instances = [];
  const states: RealtimeState[] = [];
  const events: EventEnvelope[] = [];
  let resyncs = 0;
  const time = fakeClock();
  const source = createOrgEventSource({
    baseUrl: 'http://api.test/',
    orgId: ORG,
    ...over,
    onEvent: (e) => events.push(e),
    onState: (s) => states.push(s),
    onResync: () => {
      resyncs += 1;
    },
    EventSourceImpl: FakeEventSource,
    clock: time.clock,
  });
  const current = () => FakeEventSource.instances[FakeEventSource.instances.length - 1] as FakeEventSource;
  return { source, states, events, resyncs: () => resyncs, time, current };
}

const envelope = (id: string, type = 'environment.deleted'): EventEnvelope => ({
  id,
  type: type as EventEnvelope['type'],
  schemaVersion: 1,
  source: 'cloudforge',
  organizationId: ORG,
  sequence: 1,
  subject: { kind: 'environment', id: ENV },
  environmentId: ENV,
  correlationId: null,
  causationId: null,
  occurredAt: '2027-01-05T10:22:31.123Z',
  data: { environmentId: ENV },
});
const uuidN = (n: number) => `0193f6a2-7c1e-7b11-9d7e-${String(n).padStart(12, '0')}`;

describe('createOrgEventSource: connection', () => {
  it('opens one cookie-authenticated connection with nothing secret in the URL', () => {
    const s = setup();
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(s.current().url).toBe(`http://api.test/v1/orgs/${ORG}/stream`);
    expect(s.current().init).toEqual({ withCredentials: true });
    expect(s.states).toEqual(['reconnecting']);
  });

  it('encodes the optional environment filter', () => {
    const s = setup({ environmentId: ENV });
    expect(s.current().url).toBe(`http://api.test/v1/orgs/${ORG}/stream?environmentId=${ENV}`);
  });

  it('reports "live" on open without asking for a resync the first time', () => {
    const s = setup();
    s.current().open();
    expect(s.states).toEqual(['reconnecting', 'live']);
    expect(s.resyncs()).toBe(0);
  });

  it('goes straight to "polling" when the browser has no EventSource', () => {
    const states: RealtimeState[] = [];
    const time = fakeClock();
    createOrgEventSource({
      baseUrl: 'http://api.test',
      orgId: ORG,
      onEvent: () => undefined,
      onState: (s) => states.push(s),
      onResync: () => undefined,
      clock: time.clock,
    });
    expect(states).toEqual(['reconnecting', 'polling']);
  });
});

describe('createOrgEventSource: events', () => {
  it('delivers an event of a known type once, whatever the transport repeats', () => {
    const s = setup();
    s.current().open();
    const e = envelope(uuidN(1));
    s.current().emit('environment.deleted', JSON.stringify(e));
    s.current().emit('environment.deleted', JSON.stringify(e));
    expect(s.events).toEqual([e]);
  });

  it('never hears a type it does not know, and drops text that is not an envelope', () => {
    const s = setup();
    s.current().open();
    s.current().emit('environment.teleported', JSON.stringify(envelope(uuidN(2), 'environment.teleported')));
    s.current().emit('environment.deleted', 'not json');
    s.current().emit('environment.deleted', JSON.stringify({ ...envelope(uuidN(3)), extra: true }));
    s.current().emit('environment.deleted', JSON.stringify({ ...envelope(uuidN(4)), schemaVersion: 2 }));
    expect(s.events).toEqual([]);
    // A known type reaches the listener, an unknown one has none.
    expect(s.current().listeners.has('environment.teleported')).toBe(false);
    expect(s.current().listeners.has('environment.deleted')).toBe(true);
  });

  it('remembers the last 1,000 ids and forgets older ones', () => {
    const s = setup();
    s.current().open();
    for (let i = 1; i <= SEEN_EVENTS + 1; i += 1) {
      s.current().emit('environment.deleted', JSON.stringify(envelope(uuidN(i))));
    }
    expect(s.events).toHaveLength(SEEN_EVENTS + 1);
    s.current().emit('environment.deleted', JSON.stringify(envelope(uuidN(SEEN_EVENTS + 1))));
    expect(s.events).toHaveLength(SEEN_EVENTS + 1);
    s.current().emit('environment.deleted', JSON.stringify(envelope(uuidN(1))));
    expect(s.events).toHaveLength(SEEN_EVENTS + 2);
  });

  it('asks for a resync when the server sends "resync"', () => {
    const s = setup();
    s.current().open();
    s.current().emit('resync', '{}');
    expect(s.resyncs()).toBe(1);
  });
});

describe('createOrgEventSource: fallback state machine', () => {
  it('shows "reconnecting" after one error and asks for a resync when the stream is back', () => {
    const s = setup();
    s.current().open();
    s.current().error();
    expect(s.states.at(-1)).toBe('reconnecting');
    s.current().open();
    expect(s.states.at(-1)).toBe('live');
    expect(s.resyncs()).toBe(1);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('switches to "polling" after 3 errors within 60 s and closes the connection', () => {
    const s = setup();
    s.current().open();
    s.current().error();
    s.time.advance(10_000);
    s.current().error();
    expect(s.states.at(-1)).toBe('reconnecting');
    s.time.advance(10_000);
    s.current().error();
    expect(s.states.at(-1)).toBe('polling');
    expect(FakeEventSource.open).toBe(0);
  });

  it('does not count errors that are more than 60 s apart', () => {
    const s = setup();
    s.current().open();
    s.current().error();
    s.time.advance(ERROR_WINDOW_MS + 1);
    s.current().error();
    s.time.advance(ERROR_WINDOW_MS + 1);
    s.current().error();
    expect(s.states.at(-1)).toBe('reconnecting');
    expect(FakeEventSource.open).toBe(1);
  });

  it('treats a connection the browser closed for good (429, 401) as polling at once', () => {
    const s = setup();
    s.current().error(true);
    expect(s.states).toEqual(['reconnecting', 'polling']);
    expect(FakeEventSource.open).toBe(0);
  });

  it('opens a new connection every 60 s while polling, and stays "polling" while it keeps failing', () => {
    const s = setup();
    s.current().error(true);
    expect(FakeEventSource.instances).toHaveLength(1);
    s.time.advance(RETRY_STREAM_MS - 1);
    expect(FakeEventSource.instances).toHaveLength(1);
    s.time.advance(1);
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(s.states.at(-1)).toBe('polling');
    s.current().error(true);
    expect(s.states.at(-1)).toBe('polling');
    expect(FakeEventSource.open).toBe(0);
    s.time.advance(RETRY_STREAM_MS);
    expect(FakeEventSource.instances).toHaveLength(3);
    // An error that is not final does not flip the indicator while polling either.
    s.current().error();
    expect(s.states.filter((x) => x === 'reconnecting')).toHaveLength(1);
  });

  it('returns to "live" and asks for a resync when a retry succeeds', () => {
    const s = setup();
    s.current().open();
    s.current().error(true);
    s.time.advance(RETRY_STREAM_MS);
    s.current().open();
    expect(s.states.at(-1)).toBe('live');
    expect(s.resyncs()).toBe(1);
    // And it is a normal connection again: later errors start counting from zero.
    s.current().error();
    expect(s.states.at(-1)).toBe('reconnecting');
  });

  it('ignores callbacks of a connection it has already replaced', () => {
    const s = setup();
    const first = s.current();
    first.open();
    first.error(true);
    s.time.advance(RETRY_STREAM_MS);
    const before = s.states.length;
    first.open();
    first.error();
    first.emit('environment.deleted', JSON.stringify(envelope(uuidN(9))));
    expect(s.states).toHaveLength(before);
    expect(s.events).toEqual([]);
  });
});

describe('createOrgEventSource: close', () => {
  it('closes the connection, cancels the retry timer and stays silent afterwards', () => {
    const s = setup();
    s.current().error(true);
    expect(s.time.pending()).toBe(1);
    const count = s.states.length;
    s.source.close();
    expect(s.time.pending()).toBe(0);
    s.time.advance(RETRY_STREAM_MS * 3);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(s.states).toHaveLength(count);
  });

  it('leaves no connection open after many open and close cycles', () => {
    FakeEventSource.instances = [];
    for (let i = 0; i < 20; i += 1) {
      const time = fakeClock();
      const source = createOrgEventSource({
        baseUrl: 'http://api.test',
        orgId: ORG,
        onEvent: () => undefined,
        onState: () => undefined,
        onResync: () => undefined,
        EventSourceImpl: FakeEventSource,
        clock: time.clock,
      });
      FakeEventSource.instances[FakeEventSource.instances.length - 1]?.open();
      source.close();
    }
    expect(FakeEventSource.instances).toHaveLength(20);
    expect(FakeEventSource.open).toBe(0);
  });
});
