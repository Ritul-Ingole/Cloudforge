import { metrics as otelMetrics } from '@opentelemetry/api';
import type { Counter as OtelCounter, Histogram as OtelHistogram, Meter } from '@opentelemetry/api';

/**
 * Every metric of OBSERVABILITY section 2, defined once: name, kind, unit and the label names. Labels are bounded;
 * none may hold an organization, environment or operation ID. `target` is always the target kind (`simulated`,
 * `local_docker`, `aws`), never the organization's name for a target.
 *
 * @see docs/operations/OBSERVABILITY.md#2-metrics
 */

/** Histogram buckets in seconds (CF-077 section 5). */
export const HTTP_BUCKETS: readonly number[] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
/** Operations, phases, time to ready and cleanup lag. */
export const OPERATION_BUCKETS: readonly number[] = [1, 5, 10, 30, 60, 120, 300, 600, 1200, 1800];
/** Terraform commands, builds and AI calls. */
export const COMMAND_BUCKETS: readonly number[] = [1, 5, 15, 30, 60, 120, 300, 600, 1200];

export type MetricKind = 'counter' | 'histogram' | 'gauge';

export type MetricDef = {
  readonly name: string;
  readonly kind: MetricKind;
  readonly unit: string;
  readonly labels: readonly string[];
  readonly buckets?: readonly number[];
  readonly description: string;
};

const def = (
  name: string,
  kind: MetricKind,
  unit: string,
  labels: readonly string[],
  description: string,
  buckets?: readonly number[],
): MetricDef => ({ name, kind, unit, labels, description, ...(buckets === undefined ? {} : { buckets }) });

export const METRIC_DEFS: readonly MetricDef[] = [
  def('cf_http_requests_total', 'counter', 'requests', ['route', 'method', 'status_class'], 'HTTP requests'),
  def(
    'cf_http_request_duration_seconds',
    'histogram',
    's',
    ['route', 'method'],
    'HTTP request duration',
    HTTP_BUCKETS,
  ),
  def('cf_sse_connections', 'gauge', 'connections', [], 'Open event stream connections'),
  def('cf_compile_duration_seconds', 'histogram', 's', ['status'], 'Compiler run duration', HTTP_BUCKETS),
  def('cf_operations_total', 'counter', 'ops', ['type', 'outcome'], 'Finished operation attempts'),
  def(
    'cf_operation_duration_seconds',
    'histogram',
    's',
    ['type', 'outcome'],
    'Operation attempt duration',
    OPERATION_BUCKETS,
  ),
  def(
    'cf_operation_phase_duration_seconds',
    'histogram',
    's',
    ['type', 'phase'],
    'Operation phase duration',
    OPERATION_BUCKETS,
  ),
  def('cf_operations_in_flight', 'gauge', 'ops', ['type'], 'Operations being executed'),
  def('cf_queue_messages_received_total', 'counter', 'msgs', ['result'], 'Queue messages received'),
  def('cf_dlq_depth', 'gauge', 'msgs', [], 'Dead-letter queue depth'),
  def('cf_outbox_lag_seconds', 'gauge', 's', [], 'Age of the oldest unpublished outbox row'),
  def('cf_outbox_publish_failures_total', 'counter', 'rows', [], 'Outbox rows that failed to publish'),
  def('cf_lease_lost_total', 'counter', 'events', ['type'], 'Operation leases lost'),
  def('cf_reaper_actions_total', 'counter', 'events', ['action'], 'Lease reaper actions'),
  def('cf_mutex_repairs_total', 'counter', 'events', ['kind'], 'Active-operation mutex repairs'),
  def(
    'cf_terraform_command_duration_seconds',
    'histogram',
    's',
    ['command', 'target', 'exit'],
    'Terraform command duration',
    COMMAND_BUCKETS,
  ),
  def(
    'cf_build_duration_seconds',
    'histogram',
    's',
    ['target', 'outcome'],
    'Image build duration',
    COMMAND_BUCKETS,
  ),
  def('cf_environments', 'gauge', 'envs', ['status', 'target'], 'Environments by status and target kind'),
  def(
    'cf_time_to_ready_seconds',
    'histogram',
    's',
    ['target'],
    'Apply creation to environment ready',
    OPERATION_BUCKETS,
  ),
  def(
    'cf_cleanup_lag_seconds',
    'histogram',
    's',
    ['target', 'reason'],
    'Expiry or delete request to deletion',
    OPERATION_BUCKETS,
  ),
  def('cf_orphans', 'gauge', 'resources', ['target'], 'Orphaned resources found by the last scan'),
  def('cf_ai_requests_total', 'counter', 'requests', ['feature', 'provider', 'status'], 'AI requests'),
  def(
    'cf_ai_latency_seconds',
    'histogram',
    's',
    ['feature', 'provider'],
    'AI request latency',
    COMMAND_BUCKETS,
  ),
  def('cf_ai_tokens_total', 'counter', 'tokens', ['feature', 'direction'], 'AI tokens'),
  def('cf_webhook_deliveries_total', 'counter', 'deliveries', ['outcome'], 'Webhook delivery attempts'),
];

const BY_NAME = new Map(METRIC_DEFS.map((d) => [d.name, d]));

const UUID_SHAPE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export type LabelViolation = { metric: string; reason: string };
const violations: LabelViolation[] = [];

/** Samples dropped because a label was unknown, missing or UUID-shaped. Tests assert this stays empty. */
export function labelViolations(): readonly LabelViolation[] {
  return violations;
}
export function resetLabelViolations(): void {
  violations.length = 0;
}

function violation(metric: string, reason: string): void {
  if (violations.length < 100) violations.push({ metric, reason });
}

/** True when `labels` has exactly the metric's label names and no value looks like an ID. */
function checkLabels(d: MetricDef, labels: Record<string, string> | undefined): boolean {
  const given = Object.keys(labels ?? {});
  if (given.length !== d.labels.length || !d.labels.every((l) => given.includes(l))) {
    violation(d.name, `labels must be exactly: ${d.labels.join(',')}`);
    return false;
  }
  for (const [k, v] of Object.entries(labels ?? {})) {
    if (UUID_SHAPE.test(v)) {
      violation(d.name, `label ${k} holds a UUID-shaped value`);
      return false;
    }
  }
  return true;
}

type Instrument =
  | { kind: 'counter'; i: OtelCounter }
  | { kind: 'histogram'; i: OtelHistogram }
  | { kind: 'gauge'; values: Map<string, { labels: Record<string, string>; value: number }> };

let instruments = new Map<string, Instrument>();

function build(meter: Meter): Map<string, Instrument> {
  const out = new Map<string, Instrument>();
  for (const d of METRIC_DEFS) {
    const base = { unit: d.unit, description: d.description };
    if (d.kind === 'counter') {
      out.set(d.name, { kind: 'counter', i: meter.createCounter(d.name, base) });
    } else if (d.kind === 'histogram') {
      out.set(d.name, {
        kind: 'histogram',
        i: meter.createHistogram(d.name, {
          ...base,
          ...(d.buckets === undefined ? {} : { advice: { explicitBucketBoundaries: [...d.buckets] } }),
        }),
      });
    } else {
      const values = new Map<string, { labels: Record<string, string>; value: number }>();
      meter.createObservableGauge(d.name, base).addCallback((result) => {
        for (const v of values.values()) result.observe(v.value, v.labels);
      });
      out.set(d.name, { kind: 'gauge', values });
    }
  }
  return out;
}

/**
 * Rebuilds every instrument from the current global meter provider. `startTelemetry` calls it after the SDK is
 * registered and after it is shut down (then the meter is a no-op). Gauge values are kept per instrument.
 */
export function rebindInstruments(): void {
  instruments = build(otelMetrics.getMeter('cloudforge'));
}
rebindInstruments();

const labelKey = (labels: Record<string, string>): string => JSON.stringify(Object.entries(labels).sort());

/** Records one sample by metric name (the `Telemetry.record` implementation). Unknown names are ignored. */
export function recordMetric(name: string, value: number, labels?: Record<string, string>): void {
  const d = BY_NAME.get(name);
  const inst = instruments.get(name);
  if (d === undefined || inst === undefined || !Number.isFinite(value)) return;
  if (!checkLabels(d, labels)) return;
  const attrs = labels ?? {};
  if (inst.kind === 'counter') inst.i.add(value, attrs);
  else if (inst.kind === 'histogram') inst.i.record(value, attrs);
  else inst.values.set(labelKey(attrs), { labels: attrs, value });
}

/**
 * Forgets the values of gauges that only the scheduler leader reports (`cf_dlq_depth`, `cf_outbox_lag_seconds`,
 * `cf_orphans`, `cf_environments`), so a process that lost leadership stops exporting stale numbers.
 */
export function clearLeaderGauges(): void {
  for (const name of LEADER_GAUGES) {
    const inst = instruments.get(name);
    if (inst?.kind === 'gauge') inst.values.clear();
  }
}
export const LEADER_GAUGES: readonly string[] = [
  'cf_dlq_depth',
  'cf_outbox_lag_seconds',
  'cf_orphans',
  'cf_environments',
];

export type Counter<L> = { add(value: number, labels: L): void };
export type Histogram<L> = { record(value: number, labels: L): void };
export type Gauge<L> = { set(value: number, labels: L): void };
type Labels = Record<string, string>;
/** A metric without labels: the label object is empty. */
export type NoLabels = Record<string, never>;

const counter = <L extends Labels>(name: string): Counter<L> => ({
  add: (v, l) => {
    recordMetric(name, v, l);
  },
});
const histogram = <L extends Labels>(name: string): Histogram<L> => ({
  record: (v, l) => {
    recordMetric(name, v, l);
  },
});
const gauge = <L extends Labels>(name: string): Gauge<L> => ({
  set: (v, l) => {
    recordMetric(name, v, l);
  },
});

type TargetKind = 'simulated' | 'local_docker' | 'aws';

/**
 * One typed property per metric of section 2. They call the current instruments, so they stay valid when the SDK
 * is started or shut down; before the SDK starts they do nothing.
 */
export const metrics = {
  httpRequestsTotal: counter<{
    route: string;
    method: string;
    status_class: '2xx' | '3xx' | '4xx' | '5xx';
  }>('cf_http_requests_total'),
  httpRequestDurationSeconds: histogram<{ route: string; method: string }>(
    'cf_http_request_duration_seconds',
  ),
  sseConnections: gauge<NoLabels>('cf_sse_connections'),
  compileDurationSeconds: histogram<{ status: 'feasible' | 'infeasible' | 'rejected' }>(
    'cf_compile_duration_seconds',
  ),
  operationsTotal: counter<{ type: string; outcome: string }>('cf_operations_total'),
  operationDurationSeconds: histogram<{ type: string; outcome: string }>('cf_operation_duration_seconds'),
  operationPhaseDurationSeconds: histogram<{ type: string; phase: string }>(
    'cf_operation_phase_duration_seconds',
  ),
  operationsInFlight: gauge<{ type: string }>('cf_operations_in_flight'),
  queueMessagesReceivedTotal: counter<{ result: 'processed' | 'duplicate' | 'poison' | 'deferred' }>(
    'cf_queue_messages_received_total',
  ),
  dlqDepth: gauge<NoLabels>('cf_dlq_depth'),
  outboxLagSeconds: gauge<NoLabels>('cf_outbox_lag_seconds'),
  outboxPublishFailuresTotal: counter<NoLabels>('cf_outbox_publish_failures_total'),
  leaseLostTotal: counter<{ type: string }>('cf_lease_lost_total'),
  reaperActionsTotal: counter<{ action: 'requeue' | 'outcome_unknown' | 'fail' }>('cf_reaper_actions_total'),
  mutexRepairsTotal: counter<{ kind: string }>('cf_mutex_repairs_total'),
  terraformCommandDurationSeconds: histogram<{
    command: string;
    target: TargetKind;
    exit: '0' | '1' | '2' | 'timeout';
  }>('cf_terraform_command_duration_seconds'),
  buildDurationSeconds: histogram<{ target: TargetKind; outcome: string }>('cf_build_duration_seconds'),
  environments: gauge<{ status: string; target: TargetKind }>('cf_environments'),
  timeToReadySeconds: histogram<{ target: TargetKind }>('cf_time_to_ready_seconds'),
  cleanupLagSeconds: histogram<{ target: TargetKind; reason: string }>('cf_cleanup_lag_seconds'),
  orphans: gauge<{ target: TargetKind }>('cf_orphans'),
  aiRequestsTotal: counter<{ feature: string; provider: string; status: string }>('cf_ai_requests_total'),
  aiLatencySeconds: histogram<{ feature: string; provider: string }>('cf_ai_latency_seconds'),
  aiTokensTotal: counter<{ feature: string; direction: 'input' | 'output' }>('cf_ai_tokens_total'),
  webhookDeliveriesTotal: counter<{ outcome: string }>('cf_webhook_deliveries_total'),
};
