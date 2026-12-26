import { createLogger } from '@cloudforge/core';
import { memoryExporters, startTelemetry } from '../src/index.js';

/** Starts the SDK with in-memory exporters; `stop()` flushes them and returns what was exported. */
export async function startMemoryTelemetry() {
  const exporters = memoryExporters();
  const handle = await startTelemetry({
    serviceName: 'worker',
    version: '0.0.0-test',
    endpoint: null,
    logger: createLogger({ service: 'script', level: 'silent' }),
    environment: 'test',
    overrides: { traceExporter: exporters.traceExporter, metricReader: exporters.metricReader },
  });
  return {
    spans: exporters.spans,
    async stop() {
      await handle.shutdown();
      return { spans: exporters.spans, points: exporters.points, metricNames: exporters.metricNames };
    },
  };
}
