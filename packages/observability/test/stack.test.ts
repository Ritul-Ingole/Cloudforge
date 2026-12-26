import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { METRIC_DEFS } from '../src/index.js';

const STACK = path.resolve(import.meta.dirname, '../../../infra/local/observability');
const read = (rel: string): string => readFileSync(path.join(STACK, rel), 'utf8');

const NAMES = new Set(METRIC_DEFS.map((d) => d.name));

/** Metric names used in a PromQL text; histogram series suffixes are mapped back to the instrument. */
function metricsIn(text: string): string[] {
  return [
    ...new Set([...text.matchAll(/\bcf_[a-z_]+/g)].map((m) => m[0].replace(/_(bucket|sum|count)$/, ''))),
  ];
}

type Dash = { uid: string; title: string; panels: { title: string; targets: { expr: string }[] }[] };
const DASHBOARDS = ['control-plane', 'operations', 'lifecycle', 'ai'].map(
  (n) => JSON.parse(read(`grafana/dashboards/${n}.json`)) as Dash,
);

describe('T-OBS local stack files', () => {
  it('has four dashboards with the panels of OBSERVABILITY section 4', () => {
    expect(DASHBOARDS.map((d) => d.uid)).toEqual([
      'cf-control-plane',
      'cf-operations',
      'cf-lifecycle',
      'cf-ai',
    ]);
    const titles = (i: number): string[] => DASHBOARDS[i]?.panels.map((p) => p.title) ?? [];
    expect(titles(0)).toEqual(['Request rate', '5xx ratio', 'p95 latency by route', 'SSE connections']);
    expect(titles(1)).toContain('Throughput by type and outcome');
    expect(titles(1)).toContain('Outbox lag');
    expect(titles(1)).toContain('DLQ depth');
    expect(titles(2)).toEqual([
      'Environments by status and target',
      'Time to ready p95',
      'Cleanup lag p95',
      'Orphans',
    ]);
    expect(titles(3)).toEqual(['Requests by status', 'Latency p95', 'Tokens per day']);
  });

  it('uses only metrics that section 2 defines, in every panel and alert', () => {
    const exprs = DASHBOARDS.flatMap((d) => d.panels.flatMap((p) => p.targets.map((t) => t.expr)));
    expect(exprs.length).toBeGreaterThan(10);
    for (const e of exprs) {
      expect(metricsIn(e).length, e).toBeGreaterThan(0);
      for (const m of metricsIn(e)) expect(NAMES.has(m), `${m} in ${e}`).toBe(true);
    }
    for (const m of metricsIn(read('prometheus/alerts.yml'))) expect(NAMES.has(m), m).toBe(true);
  });

  it('declares the eight alerts of section 5 with their literal conditions', () => {
    const alerts = read('prometheus/alerts.yml');
    const names = [...alerts.matchAll(/- alert: (\w+)/g)].map((m) => m[1]);
    expect(names).toEqual([
      'CfHighErrorRate',
      'CfOutboxLag',
      'CfDlqNotEmpty',
      'CfLeaseChurn',
      'CfCleanupLag',
      'CfOrphans',
      'CfNeedsIntervention',
      'CfAiErrors',
    ]);
    expect(alerts).toContain('expr: cf_outbox_lag_seconds > 30\n        for: 5m');
    expect(alerts).toContain('expr: cf_dlq_depth > 0\n        for: 10m');
    expect(alerts).toContain('expr: increase(cf_reaper_actions_total[15m]) > 3');
    expect(alerts).toContain('expr: cf_orphans > 0\n        for: 30m');
    expect(alerts).toContain('expr: cf_environments{status="needs_intervention"} > 0');
    expect(alerts).toContain('> 900');
    expect(alerts).toContain('> 0.2\n        for: 15m');
    expect(alerts).toContain('> 0.05\n        for: 5m');
  });

  it('binds every port to 127.0.0.1, pins every image by digest and uses no latest tag or managed label', () => {
    const compose = read('compose.yaml');
    expect(compose).toContain('name: cloudforge-obs');
    const ports = [...compose.matchAll(/- '([^']+)'/g)].map((m) => m[1] ?? '');
    expect(ports.filter((p) => /^\d+\.\d+\.\d+\.\d+:/.test(p) || /^\d+:\d+/.test(p))).toHaveLength(4);
    for (const p of ports.filter((x) => /^[\d.]*:?\d+:\d+/.test(x)))
      expect(p.startsWith('127.0.0.1:'), p).toBe(true);
    const images = [...compose.matchAll(/image: (\S+)/g)].map((m) => m[1] ?? '');
    expect(images).toHaveLength(4);
    for (const i of images) expect(i, i).toMatch(/:[\w.-]+@sha256:[0-9a-f]{64}$/);
    expect(images.some((i) => i.includes(':latest'))).toBe(false);
    expect(compose).not.toMatch(/managed/i);
  });

  it('gives Grafana anonymous Viewer access and no default admin account', () => {
    const compose = read('compose.yaml');
    expect(compose).toContain('GF_AUTH_ANONYMOUS_ORG_ROLE: Viewer');
    expect(compose).toContain("GF_SECURITY_DISABLE_INITIAL_ADMIN_CREATION: 'true'");
  });

  it('keeps the Prometheus exporter free of name suffixes', () => {
    expect(read('otel-collector.yaml')).toContain('translation_strategy: UnderscoreEscapingWithoutSuffixes');
  });
});
