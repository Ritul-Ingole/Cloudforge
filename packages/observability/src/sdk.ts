import { DiagLogLevel, context, diag, metrics as otelMetrics, propagation, trace } from '@opentelemetry/api';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { NodeSDK } from '@opentelemetry/sdk-node';
import type { NodeSDKConfiguration } from '@opentelemetry/sdk-node';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import type { IMetricReader } from '@opentelemetry/sdk-metrics';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import type { Logger } from '@cloudforge/core';
import { rebindInstruments } from './metrics.js';

/** Metrics are exported this often. */
export const METRIC_INTERVAL_MS = 15_000;
/** Exporter errors reach the log at most this often. */
export const EXPORT_ERROR_LOG_INTERVAL_MS = 60_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;
/** Bounds one export including its retries, so an unreachable Collector cannot hold the process open at exit. */
const EXPORT_TIMEOUT_MS = 3_000;

export type TelemetryOptions = {
  /** The process role. */
  serviceName: 'api' | 'worker';
  version: string;
  /** `OTEL_EXPORTER_OTLP_ENDPOINT`, for example `http://localhost:4318`. Null turns telemetry off. */
  endpoint: string | null;
  logger: Logger;
  /** The `service.name` resource attribute (config `otel.serviceName`). Defaults to `cloudforge-<role>`. */
  resourceServiceName?: string;
  /** The `deployment.environment` resource attribute (`NODE_ENV`). */
  environment?: string;
  /** Tests only: replace the OTLP exporters. */
  overrides?: { traceExporter?: NodeSDKConfiguration['traceExporter']; metricReader?: IMetricReader };
};

export type TelemetryHandle = { shutdown(): Promise<void> };

const OFF: TelemetryHandle = { shutdown: () => Promise.resolve() };

/** `<endpoint>/v1/<signal>` without a doubled slash. */
export function signalUrl(endpoint: string, signal: 'traces' | 'metrics'): string {
  return `${endpoint.replace(/\/+$/, '')}/v1/${signal}`;
}

/**
 * Routes OpenTelemetry's own diagnostics to the app logger at `debug`, at most once a minute, so an unreachable
 * Collector never fills the log and never stops the app.
 */
function routeDiagnostics(logger: Logger): void {
  let last = 0;
  const report = (message: string): void => {
    const now = Date.now();
    if (now - last < EXPORT_ERROR_LOG_INTERVAL_MS) return;
    last = now;
    logger.debug({ otel: message.slice(0, 200) }, 'telemetry export problem');
  };
  const noop = (): void => undefined;
  diag.setLogger({ error: report, warn: report, info: noop, debug: noop, verbose: noop }, DiagLogLevel.WARN);
}

/**
 * Starts OpenTelemetry (traces and metrics over OTLP HTTP). With no endpoint nothing starts and every instrument is
 * a no-op. The sampler is OpenTelemetry's default, parent-based always-on.
 *
 * @see docs/operations/OBSERVABILITY.md
 */
export function startTelemetry(o: TelemetryOptions): Promise<TelemetryHandle> {
  if (o.endpoint === null && o.overrides === undefined) return Promise.resolve(OFF);
  const endpoint = o.endpoint ?? 'http://127.0.0.1:4318';
  routeDiagnostics(o.logger);
  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: o.resourceServiceName ?? `cloudforge-${o.serviceName}`,
    [ATTR_SERVICE_VERSION]: o.version,
    'deployment.environment': o.environment ?? 'local',
  });
  const sdk = new NodeSDK({
    resource,
    // The default detectors add the command line, OS user and host ID to every span and metric.
    autoDetectResources: false,
    traceExporter:
      o.overrides?.traceExporter ??
      new OTLPTraceExporter({ url: signalUrl(endpoint, 'traces'), timeoutMillis: EXPORT_TIMEOUT_MS }),
    metricReaders: [
      o.overrides?.metricReader ??
        new PeriodicExportingMetricReader({
          exporter: new OTLPMetricExporter({
            url: signalUrl(endpoint, 'metrics'),
            timeoutMillis: EXPORT_TIMEOUT_MS,
          }),
          exportIntervalMillis: METRIC_INTERVAL_MS,
        }),
    ],
  });
  sdk.start();
  rebindInstruments();
  o.logger.info({ endpoint: o.endpoint === null ? 'test' : 'configured' }, 'telemetry started');

  return Promise.resolve({
    async shutdown() {
      const timeout = new Promise<void>((resolve) => {
        setTimeout(resolve, SHUTDOWN_TIMEOUT_MS).unref();
      });
      await Promise.race([sdk.shutdown().catch(() => undefined), timeout]);
      trace.disable();
      otelMetrics.disable();
      context.disable();
      propagation.disable();
      diag.disable();
      rebindInstruments();
    },
  });
}
