import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '@cloudforge/core';
import type * as MetricModule from '@opentelemetry/exporter-metrics-otlp-http';
import type * as TraceModule from '@opentelemetry/exporter-trace-otlp-http';
import { createTelemetry, metrics, startTelemetry } from '../src/index.js';
import { signalUrl } from '../src/sdk.js';
import { startMemoryTelemetry } from './helpers.js';

// Count exporter constructions; the real classes still do the work in the other tests.
const exporters = vi.hoisted(() => ({ trace: vi.fn(), metric: vi.fn() }));
vi.mock('@opentelemetry/exporter-trace-otlp-http', async (importOriginal) => {
  const real = await importOriginal<typeof TraceModule>();
  return {
    OTLPTraceExporter: class extends real.OTLPTraceExporter {
      constructor(...args: ConstructorParameters<typeof real.OTLPTraceExporter>) {
        super(...args);
        exporters.trace();
      }
    },
  };
});
vi.mock('@opentelemetry/exporter-metrics-otlp-http', async (importOriginal) => {
  const real = await importOriginal<typeof MetricModule>();
  return {
    OTLPMetricExporter: class extends real.OTLPMetricExporter {
      constructor(...args: ConstructorParameters<typeof real.OTLPMetricExporter>) {
        super(...args);
        exporters.metric();
      }
    },
  };
});

const silent = createLogger({ service: 'script', level: 'silent' });

describe('T-OBS telemetry bootstrap', () => {
  it('builds OTLP HTTP URLs that end in /v1/traces and /v1/metrics', () => {
    expect(signalUrl('http://localhost:4318', 'traces')).toBe('http://localhost:4318/v1/traces');
    expect(signalUrl('http://localhost:4318/', 'metrics')).toBe('http://localhost:4318/v1/metrics');
  });

  it('does nothing without an endpoint: instruments are no-ops and shutdown resolves', async () => {
    const handle = await startTelemetry({ serviceName: 'api', version: '1', endpoint: null, logger: silent });
    metrics.operationsTotal.add(1, { type: 'apply', outcome: 'succeeded' });
    createTelemetry().record('cf_dlq_depth', 4);
    expect(createTelemetry().traceparent()).toBeNull();
    await handle.shutdown();
  });

  it('creates no exporter and no network handle without an endpoint', async () => {
    const before = process.getActiveResourcesInfo().length;
    const handle = await startTelemetry({ serviceName: 'api', version: '1', endpoint: null, logger: silent });
    expect(process.getActiveResourcesInfo()).toHaveLength(before);
    expect(exporters.trace).not.toHaveBeenCalled();
    expect(exporters.metric).not.toHaveBeenCalled();
    await handle.shutdown();
  });

  it('can be started and shut down more than once in one process', async () => {
    for (let i = 0; i < 2; i += 1) {
      const run = await startMemoryTelemetry();
      await createTelemetry().withSpan('again', {}, () => Promise.resolve());
      const out = await run.stop();
      expect(out.spans.map((s) => s.name)).toEqual(['again']);
    }
  });

  it('carries service.name, service.version and deployment.environment on spans', async () => {
    const run = await startMemoryTelemetry();
    await createTelemetry().withSpan('r', {}, () => Promise.resolve());
    const { spans } = await run.stop();
    const attrs = spans[0]?.resource.attributes;
    expect(attrs?.['service.name']).toBe('cloudforge-worker');
    expect(attrs?.['service.version']).toBe('0.0.0-test');
    expect(attrs?.['deployment.environment']).toBe('test');
    expect(Object.keys(attrs ?? {}).filter((k) => /^(process|host|os)\./.test(k))).toEqual([]);
  });

  it('keeps running and shuts down in time when the Collector is unreachable', async () => {
    const handle = await startTelemetry({
      serviceName: 'worker',
      version: '1',
      endpoint: 'http://127.0.0.1:1',
      logger: silent,
      resourceServiceName: 'cloudforge-worker',
    });
    const out = await createTelemetry().withSpan('dead', {}, () => Promise.resolve('still works'));
    metrics.operationsTotal.add(1, { type: 'apply', outcome: 'succeeded' });
    expect(out).toBe('still works');
    const started = Date.now();
    await handle.shutdown();
    expect(Date.now() - started).toBeLessThan(8000);
  }, 20_000);
});
