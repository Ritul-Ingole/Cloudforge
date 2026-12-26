import { SpanStatusCode, context, trace } from '@opentelemetry/api';
import type { Span, SpanContext } from '@opentelemetry/api';
import type { SpanAttributes, SpanOptions, Telemetry, TelemetrySpan } from '@cloudforge/core';
import { recordMetric } from './metrics.js';

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/** The W3C `traceparent` of the active span, or null when no valid span is active. */
export function currentTraceparent(): string | null {
  const sc = trace.getActiveSpan()?.spanContext();
  if (sc === undefined || !trace.isSpanContextValid(sc)) return null;
  return `00-${sc.traceId}-${sc.spanId}-${sc.traceFlags.toString(16).padStart(2, '0')}`;
}

function parseTraceparent(value: string | null | undefined): SpanContext | null {
  const m = value === null || value === undefined ? null : TRACEPARENT.exec(value);
  if (m?.[1] === undefined || m[2] === undefined || m[3] === undefined) return null;
  const sc: SpanContext = {
    traceId: m[1],
    spanId: m[2],
    traceFlags: Number.parseInt(m[3], 16),
    isRemote: true,
  };
  return trace.isSpanContextValid(sc) ? sc : null;
}

/** The trace and span IDs of the active span, for log lines. Null when there is none. */
export function currentTraceIds(): { traceId: string; spanId: string } | null {
  const sc = trace.getActiveSpan()?.spanContext();
  if (sc === undefined || !trace.isSpanContextValid(sc)) return null;
  return { traceId: sc.traceId, spanId: sc.spanId };
}

/**
 * Runs `fn` inside a span named `name`. An error is recorded as the span status and the error type (never the message
 * or the stack, which could hold secrets) and rethrown. The span always ends. `options.linkTo` adds a link to the
 * span of a `traceparent`.
 *
 * @see docs/operations/OBSERVABILITY.md#3-traces
 */
export async function withSpan<T>(
  name: string,
  attrs: SpanAttributes,
  fn: (span: TelemetrySpan) => Promise<T>,
  options: SpanOptions = {},
): Promise<T> {
  const tracer = trace.getTracer('cloudforge');
  const link = parseTraceparent(options.linkTo);
  const span: Span = tracer.startSpan(
    name,
    { attributes: attrs, ...(link === null ? {} : { links: [{ context: link }] }) },
    context.active(),
  );
  try {
    return await context.with(trace.setSpan(context.active(), span), () =>
      fn({ setAttribute: (k, v) => void span.setAttribute(k, v) }),
    );
  } catch (err) {
    const type = err instanceof Error ? (err.name === 'Error' ? 'Error' : err.name) : 'unknown';
    const code = err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
    span.setAttribute('error.type', code ?? type);
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw err;
  } finally {
    span.end();
  }
}

/** A span that the caller ends by hand (a request handled over several callbacks). */
export type ManualSpan = {
  setAttribute(key: string, value: string | number | boolean): void;
  /** Marks the span as failed. */
  fail(): void;
  end(): void;
  /** Runs `fn` with this span active, so spans and log lines inside it belong to it. */
  run<T>(fn: () => T): T;
};

/** Starts a span that stays open until `end()`. Prefer `withSpan` when the work is one promise. */
export function startSpan(name: string, attrs: SpanAttributes, parent?: string | null): ManualSpan {
  // A valid incoming `traceparent` makes the caller's span the parent; anything else is ignored.
  const remote = parseTraceparent(parent);
  const base = remote === null ? context.active() : trace.setSpanContext(context.active(), remote);
  const span = trace.getTracer('cloudforge').startSpan(name, { attributes: attrs }, base);
  let ended = false;
  return {
    setAttribute: (k, v) => void span.setAttribute(k, v),
    fail: () => void span.setStatus({ code: SpanStatusCode.ERROR }),
    end: () => {
      if (ended) return;
      ended = true;
      span.end();
    },
    run: (fn) => context.with(trace.setSpan(base, span), fn),
  };
}

/** The `Telemetry` the apps hand to packages: spans, the active `traceparent` and metric samples by name. */
export function createTelemetry(): Telemetry {
  return {
    withSpan,
    traceparent: currentTraceparent,
    record: recordMetric,
  };
}
