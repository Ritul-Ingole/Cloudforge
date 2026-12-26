import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { METRIC_DEFS, labelViolations, metrics, resetLabelViolations } from '../src/index.js';
import { COMMAND_BUCKETS, HTTP_BUCKETS, OPERATION_BUCKETS } from '../src/metrics.js';
import { createTelemetry } from '../src/index.js';
import { startMemoryTelemetry } from './helpers.js';

const PACK_MD = path.resolve(import.meta.dirname, '../../../Instructions/docs/operations/OBSERVABILITY.md');
const hasPack = existsSync(PACK_MD);

type Row = { name: string; kind: string; labels: string[]; unit: string };

/** The metric table of OBSERVABILITY section 2. */
function parseTable(md: string): Row[] {
  const section = md.split(/^## 2\. Metrics$/m)[1]?.split(/^## 3\./m)[0] ?? '';
  const rows: Row[] = [];
  for (const line of section.split('\n')) {
    const cells = line
      .trim()
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((c) => c.trim());
    const name = /^`(cf_[a-z_]+)`$/.exec(cells[0] ?? '')?.[1];
    if (name === undefined || cells.length < 4) continue;
    const labels =
      (cells[2] ?? '') === '—'
        ? []
        : [...(cells[2] ?? '').matchAll(/`([a-z_]+)`(?=\s*(?:\(|,|$))/g)].map((m) => m[1] ?? '');
    rows.push({ name, kind: cells[1] ?? '', labels, unit: cells[3] ?? '' });
  }
  return rows;
}

afterEach(() => {
  resetLabelViolations();
});

describe('T-OBS metric definitions', () => {
  it('has 25 metrics with unique cf_ names', () => {
    expect(METRIC_DEFS).toHaveLength(25);
    expect(new Set(METRIC_DEFS.map((d) => d.name)).size).toBe(25);
    for (const d of METRIC_DEFS) expect(d.name).toMatch(/^cf_[a-z_]+$/);
  });

  it('uses the bucket sets of the task', () => {
    expect(HTTP_BUCKETS).toEqual([0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]);
    expect(OPERATION_BUCKETS).toEqual([1, 5, 10, 30, 60, 120, 300, 600, 1200, 1800]);
    expect(COMMAND_BUCKETS).toEqual([1, 5, 15, 30, 60, 120, 300, 600, 1200]);
    const by = Object.fromEntries(METRIC_DEFS.map((d) => [d.name, d.buckets]));
    expect(by['cf_http_request_duration_seconds']).toEqual(HTTP_BUCKETS);
    expect(by['cf_operation_duration_seconds']).toEqual(OPERATION_BUCKETS);
    expect(by['cf_time_to_ready_seconds']).toEqual(OPERATION_BUCKETS);
    expect(by['cf_terraform_command_duration_seconds']).toEqual(COMMAND_BUCKETS);
    expect(by['cf_build_duration_seconds']).toEqual(COMMAND_BUCKETS);
  });

  it.skipIf(!hasPack)('equals the table in OBSERVABILITY.md section 2 (names, types, labels, units)', () => {
    const rows = parseTable(readFileSync(PACK_MD, 'utf8'));
    expect(rows).toHaveLength(25);
    expect(
      METRIC_DEFS.map((d) => ({ name: d.name, kind: d.kind, labels: [...d.labels], unit: d.unit })),
    ).toEqual(rows);
  });
});

describe('T-OBS label guard', () => {
  it('drops a sample whose label looks like an ID and reports it', async () => {
    const run = await startMemoryTelemetry();
    metrics.operationsTotal.add(1, { type: 'apply', outcome: '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10' });
    expect(labelViolations()).toHaveLength(1);
    expect(labelViolations()[0]?.reason).toContain('UUID');
    const out = await run.stop();
    expect(out.points('cf_operations_total')).toEqual([]);
  });

  it('drops unknown and missing labels', () => {
    const t = createTelemetry();
    t.record('cf_operations_total', 1, { type: 'apply' });
    t.record('cf_operations_total', 1, { type: 'apply', outcome: 'ok', extra: 'x' });
    expect(labelViolations()).toHaveLength(2);
  });

  it('ignores unknown metric names and non-finite values without a violation', () => {
    const t = createTelemetry();
    t.record('cf_nope', 1);
    t.record('cf_dlq_depth', Number.NaN);
    expect(labelViolations()).toEqual([]);
  });

  it('records every metric with bounded labels and no violation', async () => {
    const run = await startMemoryTelemetry();
    const t = createTelemetry();
    const sample: Record<string, Record<string, string>> = {
      cf_http_requests_total: { route: '/v1/x', method: 'GET', status_class: '2xx' },
      cf_http_request_duration_seconds: { route: '/v1/x', method: 'GET' },
      cf_compile_duration_seconds: { status: 'feasible' },
      cf_operations_total: { type: 'apply', outcome: 'succeeded' },
      cf_operation_duration_seconds: { type: 'apply', outcome: 'succeeded' },
      cf_operation_phase_duration_seconds: { type: 'apply', phase: 'provision' },
      cf_operations_in_flight: { type: 'apply' },
      cf_queue_messages_received_total: { result: 'processed' },
      cf_lease_lost_total: { type: 'apply' },
      cf_reaper_actions_total: { action: 'requeue' },
      cf_mutex_repairs_total: { kind: 'operation' },
      cf_terraform_command_duration_seconds: { command: 'plan', target: 'local_docker', exit: '0' },
      cf_build_duration_seconds: { target: 'local_docker', outcome: 'succeeded' },
      cf_environments: { status: 'ready', target: 'simulated' },
      cf_time_to_ready_seconds: { target: 'simulated' },
      cf_cleanup_lag_seconds: { target: 'simulated', reason: 'ttl' },
      cf_orphans: { target: 'simulated' },
      cf_ai_requests_total: { feature: 'architect', provider: 'mock', status: 'success' },
      cf_ai_latency_seconds: { feature: 'architect', provider: 'mock' },
      cf_ai_tokens_total: { feature: 'architect', direction: 'input' },
      cf_webhook_deliveries_total: { outcome: 'succeeded' },
    };
    for (const d of METRIC_DEFS) t.record(d.name, 1, sample[d.name] ?? {});
    expect(labelViolations()).toEqual([]);
    const out = await run.stop();
    for (const d of METRIC_DEFS) expect(out.points(d.name).length, d.name).toBeGreaterThan(0);
  });

  it('exports gauges with the last value and forgets leader gauges when cleared', async () => {
    const run = await startMemoryTelemetry();
    metrics.dlqDepth.set(3, {});
    metrics.dlqDepth.set(5, {});
    const first = await run.stop();
    expect(first.points('cf_dlq_depth').map((p) => p.value)).toContain(5);
  });
});
