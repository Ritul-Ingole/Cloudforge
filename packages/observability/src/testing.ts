import {
  AggregationTemporality,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import type { NodeSDKConfiguration } from '@opentelemetry/sdk-node';

type TraceExporter = NodeSDKConfiguration['traceExporter'];
/** A finished span as the exporter receives it. */
export type SpanData = Parameters<TraceExporter['export']>[0][number];
type ExportResult = Parameters<Parameters<TraceExporter['export']>[1]>[0];
// `ExportResultCode.SUCCESS` is 0; its enum lives in a package that is not a direct dependency.
const SUCCESS = JSON.parse('{"code":0}') as ExportResult;
export type DataPoint = { attributes: Record<string, unknown>; value: unknown };

/**
 * In-memory exporters for tests: pass `traceExporter` and `metricReader` as `startTelemetry({ overrides })`, run the
 * code under test, `await handle.shutdown()` (it flushes both), then read `spans` and `points(name)`.
 */
export function memoryExporters() {
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const spans: SpanData[] = [];
  const traceExporter: TraceExporter = {
    export(batch, done) {
      spans.push(...batch);
      done(SUCCESS);
    },
    shutdown: () => Promise.resolve(),
  };
  const metricReader = new PeriodicExportingMetricReader({
    exporter: metricExporter,
    exportIntervalMillis: 3_600_000,
  });
  /** Every data point of the metric called `name`: its attributes and value (a number, or a histogram). */
  const points = (name: string): DataPoint[] =>
    metricExporter
      .getMetrics()
      .flatMap((b) => b.scopeMetrics.flatMap((sm) => sm.metrics))
      .filter((m) => m.descriptor.name === name)
      .flatMap((m) => m.dataPoints.map((p) => ({ attributes: { ...p.attributes }, value: p.value })));
  /** Names of every metric that was exported. */
  const metricNames = (): string[] => [
    ...new Set(
      metricExporter
        .getMetrics()
        .flatMap((b) => b.scopeMetrics.flatMap((sm) => sm.metrics.map((m) => m.descriptor.name))),
    ),
  ];
  return { traceExporter, metricReader, spans, points, metricNames };
}
