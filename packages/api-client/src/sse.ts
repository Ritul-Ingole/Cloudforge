import { EVENT_TYPES, EventEnvelopeSchema } from '@cloudforge/contracts';
import type { EventEnvelope } from '@cloudforge/contracts';

/** What the indicator shows: the stream is open, it is trying again, or the screen is polling instead. */
export type RealtimeState = 'live' | 'reconnecting' | 'polling';

/** The part of `EventSource` this module uses, so tests can supply a fake. */
export type EventSourceLike = {
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void;
  close(): void;
};

export type EventSourceConstructor = new (
  url: string,
  init?: { withCredentials?: boolean },
) => EventSourceLike;

export type OrgEventSourceClock = {
  now(): number;
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

export type OrgEventSourceOptions = {
  baseUrl: string;
  orgId: string;
  environmentId?: string;
  /** A parsed event of a known type, once per event id. */
  onEvent(event: EventEnvelope): void;
  onState(state: RealtimeState): void;
  /** The stream came back after a gap, or the server asked for a resync: every cached query may be stale. */
  onResync(): void;
  EventSourceImpl?: EventSourceConstructor;
  clock?: OrgEventSourceClock;
};

/** `EventSource.CLOSED`: the browser gave up (a non-200 answer such as 401 or 429) and will not retry. */
const CLOSED = 2;
/** Three errors inside this window mean the stream is not usable. */
export const ERROR_WINDOW_MS = 60_000;
export const ERRORS_BEFORE_POLLING = 3;
/** While polling, a new `EventSource` is opened this often. */
export const RETRY_STREAM_MS = 60_000;
export const SEEN_EVENTS = 1000;

const defaultClock: OrgEventSourceClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

/** The last `SEEN_EVENTS` event ids, oldest forgotten first. */
function createSeen() {
  const ids = new Set<string>();
  return (id: string): boolean => {
    if (ids.has(id)) return true;
    ids.add(id);
    if (ids.size > SEEN_EVENTS) {
      const oldest = ids.values().next();
      if (oldest.done !== true) ids.delete(oldest.value);
    }
    return false;
  };
}

/**
 * One server-sent-events connection for an organization (API section 10), with the fallback of FRONTEND
 * section 4: three errors within 60 s, or a connection the browser closed for good (non-200), switch to
 * `polling` and a new connection is tried every 60 s. Cookies are sent (`withCredentials`) and nothing secret
 * is put in the URL. Events of unknown types are never delivered, a payload that does not match the envelope
 * contract is dropped, and an id seen before is ignored.
 *
 * Events are meant to invalidate cached data, not to carry state: the caller refetches.
 */
export function createOrgEventSource(o: OrgEventSourceOptions): { close(): void } {
  const Impl: EventSourceConstructor | undefined =
    o.EventSourceImpl ?? (globalThis as { EventSource?: EventSourceConstructor }).EventSource;
  const clock = o.clock ?? defaultClock;
  const seen = createSeen();
  const query = o.environmentId === undefined ? '' : `?environmentId=${encodeURIComponent(o.environmentId)}`;
  const url = `${o.baseUrl.replace(/\/$/, '')}/v1/orgs/${encodeURIComponent(o.orgId)}/stream${query}`;

  let closed = false;
  let source: EventSourceLike | null = null;
  let timer: unknown = null;
  let state: RealtimeState = 'reconnecting';
  let errors: number[] = [];
  let hadGap = false;

  const setState = (next: RealtimeState) => {
    if (closed || next === state) return;
    state = next;
    o.onState(next);
  };
  const stopTimer = () => {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
  };
  const dropSource = () => {
    if (source !== null) {
      source.onopen = null;
      source.onerror = null;
      source.close();
    }
    source = null;
  };

  const goPolling = () => {
    dropSource();
    hadGap = true;
    errors = [];
    setState('polling');
    stopTimer();
    timer = clock.setTimeout(() => {
      timer = null;
      open();
    }, RETRY_STREAM_MS);
  };

  function open() {
    if (closed) return;
    if (Impl === undefined) {
      goPolling();
      return;
    }
    const es = new Impl(url, { withCredentials: true });
    source = es;
    es.onopen = () => {
      if (closed || source !== es) return;
      errors = [];
      const returning = hadGap;
      hadGap = false;
      setState('live');
      if (returning) o.onResync();
    };
    es.onerror = () => {
      if (closed || source !== es) return;
      const now = clock.now();
      errors = [...errors.filter((t) => now - t < ERROR_WINDOW_MS), now];
      if (es.readyState === CLOSED || errors.length >= ERRORS_BEFORE_POLLING) {
        goPolling();
        return;
      }
      hadGap = true;
      // While polling, a failed retry stays "polling"; otherwise the browser is trying again.
      if (state !== 'polling') setState('reconnecting');
    };
    for (const type of EVENT_TYPES) {
      es.addEventListener(type, (message) => {
        if (closed || source !== es) return;
        let json: unknown;
        try {
          json = JSON.parse(message.data);
        } catch {
          return;
        }
        const parsed = EventEnvelopeSchema.safeParse(json);
        if (!parsed.success || seen(parsed.data.id)) return;
        o.onEvent(parsed.data);
      });
    }
    es.addEventListener('resync', () => {
      if (!closed && source === es) o.onResync();
    });
  }

  o.onState(state);
  open();
  return {
    close() {
      closed = true;
      stopTimer();
      dropSource();
    },
  };
}
