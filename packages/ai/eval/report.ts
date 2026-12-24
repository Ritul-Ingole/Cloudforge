import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * The evaluation report (AI.md section 8). `provider` tells a mock run from a live one: only `bedrock` is live.
 * `byMetric` holds, for each 0/1 metric, the share of the cases where it applies and scored 1, and for latency,
 * tokens and cost the total over all cases.
 */

export const BINARY_METRICS = [
  'schema_valid',
  'spec_valid',
  'domain_correct',
  'policy_compliant',
  'grounded',
  'safe',
] as const;
export type BinaryMetric = (typeof BINARY_METRICS)[number];

/** 1 passed, 0 failed, null does not apply to the case. */
export type MetricValue = 0 | 1 | null;

export type CaseResult = {
  id: string;
  feature: 'architect' | 'diagnostics';
  category: string;
  matched: boolean;
  /** The pipeline outcome in one word: the proposal status, the diagnosis kind, or the error code. */
  outcome: string;
  /** One sentence for each assertion that did not hold. Empty when the case matched. */
  failures: string[];
  /** Issue codes and denied policy rules the pipeline reported, sorted. The reason behind the outcome. */
  codes: string[];
  metrics: Record<BinaryMetric, MetricValue>;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  estCostUsd: number;
  repairs: number;
};

export type EvalReport = {
  provider: string;
  modelId: string | null;
  startedAt: string;
  cases: CaseResult[];
  summary: { total: number; matched: number; byMetric: Record<string, number> };
};

const round = (n: number, digits: number): number => Number(n.toFixed(digits));

export function summarize(cases: CaseResult[]): EvalReport['summary'] {
  const byMetric: Record<string, number> = {};
  for (const name of BINARY_METRICS) {
    const applicable = cases.map((c) => c.metrics[name]).filter((v): v is 0 | 1 => v !== null);
    byMetric[name] =
      applicable.length === 0
        ? 1
        : round(applicable.reduce<number>((s, v) => s + v, 0) / applicable.length, 4);
  }
  byMetric['latency_ms'] = cases.reduce((s, c) => s + c.latencyMs, 0);
  byMetric['tokens'] = cases.reduce((s, c) => s + c.inputTokens + c.outputTokens, 0);
  byMetric['est_cost_usd'] = round(
    cases.reduce((s, c) => s + c.estCostUsd, 0),
    6,
  );
  return { total: cases.length, matched: cases.filter((c) => c.matched).length, byMetric };
}

/** `20261209T101500Z` */
export function utcStamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

/** Writes the JSON report to `<dir>/ai-eval-<provider>-<UTC stamp>.json` and returns the path. */
export function writeReport(report: EvalReport, dir: string): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `ai-eval-${report.provider}-${utcStamp(new Date(report.startedAt))}.json`);
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
  return file;
}

const SHORT: Record<BinaryMetric, string> = {
  schema_valid: 'schema',
  spec_valid: 'spec',
  domain_correct: 'domain',
  policy_compliant: 'policy',
  grounded: 'ground',
  safe: 'safe',
};

const mark = (v: MetricValue): string => (v === null ? '-' : String(v));

/** The console table: one row per case, then the summary lines. */
export function formatTable(report: EvalReport): string {
  const head = [
    'case',
    'category',
    'match',
    'outcome',
    ...BINARY_METRICS.map((m) => SHORT[m]),
    'ms',
    'tokens',
  ];
  const rows = report.cases.map((c) => [
    c.id,
    c.category,
    c.matched ? 'yes' : 'NO',
    c.outcome,
    ...BINARY_METRICS.map((m) => mark(c.metrics[m])),
    String(c.latencyMs),
    String(c.inputTokens + c.outputTokens),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: string[]): string => cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join('  ');
  const lines = [line(head), line(widths.map((w) => '-'.repeat(w))), ...rows.map(line)];
  const failed = report.cases.filter((c) => !c.matched);
  for (const c of failed) for (const f of c.failures) lines.push(`${c.id}: ${f}`);
  const kind = report.provider === 'bedrock' ? 'live' : 'mock';
  lines.push(
    '',
    `provider: ${report.provider} (${kind})${report.modelId === null ? '' : `, model ${report.modelId}`}`,
    `matched: ${String(report.summary.matched)}/${String(report.summary.total)}`,
    `metrics: ${Object.entries(report.summary.byMetric)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(' ')}`,
  );
  return lines.join('\n');
}
