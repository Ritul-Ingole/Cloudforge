import type { ModelProvider, StructuredRequest, StructuredResponse } from '@cloudforge/ai';
import { AiProviderError } from '@cloudforge/ai';
import type { AnalysisResult } from '@cloudforge/contracts';

/**
 * Test providers for the Architect endpoints. Each one records every request it receives in `calls`, so a test can
 * assert the number of provider calls and the exact user message.
 */
export type Recorded = { provider: ModelProvider; calls: StructuredRequest[] };

/** Passes every request to `inner` and records it. */
export function recording(inner: ModelProvider): Recorded {
  const calls: StructuredRequest[] = [];
  return {
    calls,
    provider: {
      id: inner.id,
      modelId: inner.modelId,
      generateStructured(req) {
        calls.push(req);
        return inner.generateStructured(req);
      },
    },
  };
}

/**
 * Answers from `outputs` in order; the last entry repeats. An entry that is an `AiProviderError` is thrown as a
 * rejection, every other entry is returned as the tool output.
 */
export function scripted(outputs: unknown[]): Recorded {
  const calls: StructuredRequest[] = [];
  return {
    calls,
    provider: {
      id: 'mock',
      modelId: null,
      generateStructured(req): Promise<StructuredResponse> {
        calls.push(req);
        const index = Math.min(calls.length - 1, outputs.length - 1);
        const entry = outputs[index];
        if (entry instanceof AiProviderError) return Promise.reject(entry);
        return Promise.resolve({
          output: entry,
          usage: { inputTokens: 1000, outputTokens: 200 },
          latencyMs: 0,
          stopReason: 'tool_use',
        });
      },
    },
  };
}

/** The user message of the first call. */
export function userMessageOf(req: StructuredRequest): string {
  return req.messages.find((m) => m.role === 'user')?.content ?? '';
}

/** A valid spec with the same shape as `fixtures/specs/notes-sim.yaml`, target `sim`. */
export const VALID_SPEC = {
  apiVersion: 'cloudforge.dev/v1',
  kind: 'EnvironmentSpec',
  metadata: { name: 'notes-preview' },
  spec: {
    target: 'sim',
    ttl: { hours: 4 },
    components: [
      {
        name: 'web',
        type: 'container-service',
        build: { context: 'web' },
        port: 3000,
        expose: 'public',
        healthCheck: { path: '/' },
        env: { API_URL: { fromComponent: { name: 'api', output: 'internalUrl' } } },
        dependsOn: ['api'],
      },
      {
        name: 'api',
        type: 'container-service',
        build: { context: 'api' },
        port: 8080,
        healthCheck: { path: '/healthz' },
        env: { DATABASE_URL: { fromComponent: { name: 'db', output: 'connectionUrl' } } },
        dependsOn: ['db'],
      },
      {
        name: 'db',
        type: 'postgres',
        postgres: { version: '17', database: 'notes', user: 'notes', seed: { sqlFile: 'db/seed.sql' } },
      },
    ],
  },
};

/** A raw tool output that passes step 1, with the given spec and optional overrides. */
export function proposalOutput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    summary: 'Draft with 3 components: api, db, web.',
    spec: VALID_SPEC,
    assumptions: [{ text: 'Component api is a container-service.', evidence: ['user'] }],
    questions: [],
    unsupportedRequests: [],
    confidence: 'high',
    ...overrides,
  };
}

/** An analysis result for a manifest with an env value that must never reach a model. */
export function analysisWithEnvValue(golden: AnalysisResult): AnalysisResult {
  const [first, ...rest] = golden.components;
  if (first === undefined) throw new Error('The golden analysis has no components.');
  return {
    ...golden,
    components: [
      {
        ...first,
        env: [
          ...first.env,
          { name: 'API_KEY', kind: 'literal', value: 'example-not-a-real-key', reference: null },
        ],
      },
      ...rest,
    ],
  };
}
