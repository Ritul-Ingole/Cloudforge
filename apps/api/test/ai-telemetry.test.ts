import type { ModelProvider, StructuredRequest } from '@cloudforge/ai';
import { createTelemetry, memoryExporters, startTelemetry, traceLogMixin } from '@cloudforge/observability';
import { describe, expect, it } from 'vitest';
import { createLoggerWithDestination } from '../../../packages/core/src/logger.js';
import { instrumentProvider } from '../src/adapters/ai.js';

const PROMPT = 'PROMPT-SENTINEL-do-not-record';
const SECRET = 'SECRET-SENTINEL-sk-12345';

describe('ai.generate telemetry', () => {
  it('records the span and AI metrics without prompt text or secrets in spans or logs', async () => {
    const exporters = memoryExporters();
    const lines: string[] = [];
    const logger = createLoggerWithDestination(
      { service: 'api', level: 'debug', mixin: traceLogMixin },
      { write: (line: string) => void lines.push(line) },
    );
    const handle = await startTelemetry({
      serviceName: 'api',
      version: '0.0.0-test',
      endpoint: null,
      logger,
      overrides: { traceExporter: exporters.traceExporter, metricReader: exporters.metricReader },
    });
    let fail = false;
    const provider: ModelProvider = {
      id: 'mock',
      modelId: 'mock-1',
      generateStructured() {
        logger.info('inside the model call');
        if (fail) return Promise.reject(new Error(`${PROMPT} ${SECRET}`));
        return Promise.resolve({
          output: { text: `${PROMPT} ${SECRET}` },
          usage: { inputTokens: 11, outputTokens: 7 },
          latencyMs: 1,
          stopReason: 'tool_use',
        } as unknown as Awaited<ReturnType<ModelProvider['generateStructured']>>);
      },
    };
    const wrapped = instrumentProvider(provider, createTelemetry());
    const req = {
      system: SECRET,
      messages: [{ role: 'user', content: PROMPT }],
      metadata: { feature: 'architect', templateVersion: '1', organizationId: 'o', caseKey: 'k' },
    } as unknown as StructuredRequest;
    await wrapped.generateStructured(req);
    fail = true;
    await expect(wrapped.generateStructured(req)).rejects.toThrow(PROMPT);
    await handle.shutdown();

    const spans = exporters.spans.filter((s) => s.name === 'ai.generate');
    expect(spans).toHaveLength(2);
    expect(spans[0]?.attributes).toEqual({ 'cf.ai.feature': 'architect', 'cf.ai.provider': 'mock' });
    const values = (name: string) => exporters.points(name).map((p) => [p.attributes, p.value]);
    expect(values('cf_ai_requests_total')).toEqual([
      [{ feature: 'architect', provider: 'mock', status: 'success' }, 1],
      [{ feature: 'architect', provider: 'mock', status: 'error' }, 1],
    ]);
    expect(values('cf_ai_tokens_total')).toEqual([
      [{ feature: 'architect', direction: 'input' }, 11],
      [{ feature: 'architect', direction: 'output' }, 7],
    ]);
    expect(exporters.points('cf_ai_latency_seconds')).toHaveLength(1);
    const exported = JSON.stringify(
      spans.map((s) => [s.attributes, s.status, s.events, s.links, s.resource.attributes]),
    );
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('')).toContain('traceId');
    for (const text of [exported, lines.join('')]) expect(text).not.toMatch(/SENTINEL/);
  });
});
