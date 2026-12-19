import type { EventEnvelope } from '@cloudforge/contracts';

/** The part of an HTTP response a stream writes to. An Express `Response` satisfies it. */
export type SseSink = {
  writeHead(status: number, headers: Record<string, string>): unknown;
  flushHeaders(): void;
  write(chunk: string): boolean;
  end(): void;
  destroy(): void;
  readonly writableLength: number;
  once(event: 'close' | 'error', listener: () => void): unknown;
};

export type SseConnectionInit = {
  sink: SseSink;
  organizationId: string;
  /** `user:<id>` or `key:<id>`; the per-principal limit counts these. */
  principalKey: string;
  /** Only events of this environment are sent; null sends every event of the organization. */
  environmentId: string | null;
  heartbeatMs: number;
  /** A write buffer above this many bytes closes the connection (the client reconnects and replays). */
  maxBufferBytes: number;
};

export type SseConnection = {
  readonly organizationId: string;
  readonly principalKey: string;
  readonly environmentId: string | null;
  /** True once the replay is sent and buffered live events were flushed. */
  isReady(): boolean;
  isClosed(): boolean;
  /** The highest sequence sent so far, or null when nothing was sent. */
  highestSent(): bigint | null;
  /** Sends the headers and `retry: 3000`, and starts the heartbeat. */
  open(): void;
  /** Sends one event, or buffers it until the replay is done. Events of other organizations are dropped. */
  deliver(event: EventEnvelope): void;
  /** Sends replayed events at once, in the given order (before the buffered live events). */
  replay(events: readonly EventEnvelope[]): void;
  /** `event: resync`, then the stream goes on with live events. */
  resync(): void;
  /** The replay is sent: flush the live events that arrived meanwhile. */
  markReady(): void;
  /** Calls `listener` once when the connection closes, whatever the reason. */
  onClose(listener: () => void): void;
  /** Ends the connection once. `end` finishes the response; `destroy` drops the socket. */
  close(mode?: 'end' | 'destroy'): void;
};

/** Sequences remembered per connection to skip duplicates. The oldest are forgotten beyond this many. */
const SENT_WINDOW = 10_000;
const SENT_TRIM = 1_000;

/** Headers of API section 10. */
const HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

/** The SSE frame of one event: `id`, `event`, `data` (the event envelope as JSON), then a blank line. */
export function eventFrame(event: EventEnvelope): string {
  return `id: ${String(event.sequence)}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export const RETRY_FRAME = 'retry: 3000\n\n';
export const PING_FRAME = ': ping\n\n';
export const RESYNC_FRAME = 'event: resync\ndata: {}\n\n';

/**
 * One open stream. Deduplicates by the set of sequences it has sent (never by a watermark, because a
 * lower sequence can commit after a higher one). Only events of its own organization and, when set, its
 * environment are written.
 *
 * @see docs/specs/API.md#10-operations-logs-and-streaming
 */
export function createSseConnection(init: SseConnectionInit): SseConnection {
  const { sink } = init;
  const sent = new Set<bigint>();
  const pending: EventEnvelope[] = [];
  const closeListeners: (() => void)[] = [];
  let highest: bigint | null = null;
  let ready = false;
  let closed = false;
  let opened = false;
  let heartbeat: NodeJS.Timeout | undefined;

  const write = (text: string): void => {
    if (closed) return;
    sink.write(text);
    if (sink.writableLength > init.maxBufferBytes) conn.close('destroy');
  };

  const send = (event: EventEnvelope): void => {
    const seq = BigInt(event.sequence);
    if (sent.has(seq)) return;
    sent.add(seq);
    if (sent.size > SENT_WINDOW) {
      let n = 0;
      for (const old of sent) {
        sent.delete(old);
        n += 1;
        if (n >= SENT_TRIM) break;
      }
    }
    if (highest === null || seq > highest) highest = seq;
    write(eventFrame(event));
  };

  const conn: SseConnection = {
    organizationId: init.organizationId,
    principalKey: init.principalKey,
    environmentId: init.environmentId,
    isReady: () => ready,
    isClosed: () => closed,
    highestSent: () => highest,
    open() {
      if (opened || closed) return;
      opened = true;
      sink.writeHead(200, HEADERS);
      sink.flushHeaders();
      write(RETRY_FRAME);
      heartbeat = setInterval(() => {
        write(PING_FRAME);
      }, init.heartbeatMs);
      heartbeat.unref();
      sink.once('close', () => {
        conn.close('destroy');
      });
      sink.once('error', () => {
        conn.close('destroy');
      });
    },
    deliver(event) {
      if (closed) return;
      if (event.organizationId !== init.organizationId) return;
      if (init.environmentId !== null && event.environmentId !== init.environmentId) return;
      if (!ready) {
        pending.push(event);
        return;
      }
      send(event);
    },
    replay(events) {
      for (const event of events) {
        if (closed) return;
        if (event.organizationId !== init.organizationId) continue;
        if (init.environmentId !== null && event.environmentId !== init.environmentId) continue;
        send(event);
      }
    },
    resync() {
      write(RESYNC_FRAME);
    },
    markReady() {
      if (closed || ready) return;
      ready = true;
      for (const event of pending.splice(0)) send(event);
    },
    onClose(listener) {
      closeListeners.push(listener);
    },
    close(mode = 'end') {
      if (closed) return;
      closed = true;
      if (heartbeat !== undefined) clearInterval(heartbeat);
      pending.length = 0;
      if (mode === 'destroy') sink.destroy();
      else sink.end();
      for (const listener of closeListeners.splice(0)) listener();
    },
  };
  return conn;
}
