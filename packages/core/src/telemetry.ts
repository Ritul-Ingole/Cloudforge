/**
 * The telemetry port. Packages that may not import `@cloudforge/observability` (application, provisioner, db) take an
 * optional `Telemetry` and call it; the apps pass the real implementation. Metric names, labels and buckets are
 * defined once, in `@cloudforge/observability`; this port only carries a name, a value and labels.
 *
 * @see docs/operations/OBSERVABILITY.md
 */

/** Span attributes. Never put secrets, prompts, query strings or IDs of unbounded sets into metric labels. */
export type SpanAttributes = Record<string, string | number | boolean>;

/** The part of a span that callers may touch. */
export type TelemetrySpan = {
  setAttribute(key: string, value: string | number | boolean): void;
};

export type SpanOptions = {
  /** A W3C `traceparent`. The new span gets a link to it (the producing request of an operation). */
  linkTo?: string | null;
};

export interface Telemetry {
  /**
   * Runs `fn` inside a span. An error thrown by `fn` is recorded on the span and rethrown; the span always ends.
   */
  withSpan<T>(
    name: string,
    attrs: SpanAttributes,
    fn: (span: TelemetrySpan) => Promise<T>,
    options?: SpanOptions,
  ): Promise<T>;
  /** The W3C `traceparent` of the active span, or null when there is none (or telemetry is off). */
  traceparent(): string | null;
  /**
   * Records one sample for the metric called `name` (a name from OBSERVABILITY section 2): a counter adds `value`,
   * a gauge sets it, a histogram observes it. An unknown name is ignored.
   */
  record(name: string, value: number, labels?: Record<string, string>): void;
}

const NOOP_SPAN: TelemetrySpan = {
  setAttribute: () => undefined,
};

/** Does nothing, at no cost. The default when telemetry is not wired. */
export const NOOP_TELEMETRY: Telemetry = {
  withSpan: (_name, _attrs, fn) => fn(NOOP_SPAN),
  traceparent: () => null,
  record: () => undefined,
};
