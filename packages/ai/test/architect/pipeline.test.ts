import { describe, expect, it } from 'vitest';
import type { CompileInput, CompileResult } from '@cloudforge/compiler';
import { AiProviderError, buildArchitectContext, runArchitectPipeline } from '../../src/index.js';
import type {
  ArchitectContext,
  ModelProvider,
  StructuredRequest,
  StructuredResponse,
} from '../../src/index.js';

/**
 * The Architect pipeline with a scripted provider and a fake compiler. The real compiler is exercised by the API
 * integration tests (apps/api/test/architect.int.test.ts).
 */

const VALID_SPEC = {
  apiVersion: 'cloudforge.dev/v1',
  kind: 'EnvironmentSpec',
  metadata: { name: 'notes-preview' },
  spec: {
    target: 'sim',
    ttl: { hours: 4 },
    components: [
      {
        name: 'api',
        type: 'container-service',
        build: { context: 'api' },
        port: 8080,
        healthCheck: { path: '/healthz' },
      },
    ],
  },
};

const proposal = (overrides: Record<string, unknown> = {}) => ({
  summary: 'Draft with 1 component: api.',
  spec: VALID_SPEC,
  assumptions: [{ text: 'Component api is a container-service.', evidence: ['user'] }],
  questions: [],
  unsupportedRequests: [],
  confidence: 'high',
  ...overrides,
});

const context: ArchitectContext = buildArchitectContext({
  targets: [{ name: 'sim', kind: 'simulated' }],
  analysis: null,
  baseSpecYaml: null,
  secretNames: [],
});

const feasible = {
  ok: true,
  status: 'feasible',
  document: { issues: [], selected: { policy: [] } },
  planDigest: 'x',
};
const compileOk = (() => feasible) as unknown as (input: CompileInput) => CompileResult;
const compileFails = (() => ({
  ok: false,
  stage: 'resolve',
  issues: [{ path: '/spec/components/0', code: 'resolve.missing', message: 'missing', severity: 'error' }],
  document: {},
})) as unknown as (input: CompileInput) => CompileResult;

/** Answers from `outputs` in order (the last repeats). An Error entry is thrown. */
function scriptedProvider(outputs: unknown[]) {
  const calls: StructuredRequest[] = [];
  const provider: ModelProvider = {
    id: 'mock',
    modelId: null,
    generateStructured(req): Promise<StructuredResponse> {
      calls.push(req);
      const entry = outputs[Math.min(calls.length - 1, outputs.length - 1)];
      if (entry instanceof Error) return Promise.reject(entry);
      return Promise.resolve({
        output: entry,
        usage: { inputTokens: 10, outputTokens: 5 },
        latencyMs: 1,
        stopReason: 'tool_use',
      });
    },
  };
  return { provider, calls };
}

const input = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  prompt: 'a small api',
  context,
  evidenceIds: ['E1'],
  compileInputFor: () => ({}) as CompileInput,
};

describe('runArchitectPipeline', () => {
  it('T-AI-04 gives invalid_output after two structural failures, with exactly two provider calls', async () => {
    const { provider, calls } = scriptedProvider([{ summary: '' }, { summary: '' }]);
    const result = await runArchitectPipeline({ provider, compile: compileOk }, input);
    expect(result.kind).toBe('invalid_output');
    expect(calls).toHaveLength(2);
  });

  it('T-AI-04 recovers after one repair of an invalid first output, and counts the repair', async () => {
    const { provider, calls } = scriptedProvider([{ summary: '' }, proposal()]);
    const result = await runArchitectPipeline({ provider, compile: compileOk }, input);
    expect(result).toMatchObject({ kind: 'proposal', status: 'valid', repairs: 1 });
    expect(calls).toHaveLength(2);
    const repair = calls[1]?.messages.at(-1)?.content ?? '';
    expect(repair).toContain('The previous output failed validation: ');
    expect(repair).toContain('ai.output_schema');
  });

  it('takes the repair path for an invalid_response from the provider', async () => {
    const { provider, calls } = scriptedProvider([
      new AiProviderError('invalid_response', 'bad'),
      proposal(),
    ]);
    const result = await runArchitectPipeline({ provider, compile: compileOk }, input);
    expect(result).toMatchObject({ kind: 'proposal', repairs: 1 });
    expect(calls).toHaveLength(2);
  });

  it('returns valid with specYaml when the spec, target and compile are clean', async () => {
    const { provider } = scriptedProvider([proposal()]);
    const result = await runArchitectPipeline({ provider, compile: compileOk }, input);
    expect(result).toMatchObject({ kind: 'proposal', status: 'valid', repairs: 0 });
    if (result.kind !== 'proposal') throw new Error('expected a proposal');
    expect(result.specYaml).toContain('name: api');
  });

  it('returns partial when the proposal has questions', async () => {
    const { provider } = scriptedProvider([proposal({ questions: ['Which database?'] })]);
    const result = await runArchitectPipeline({ provider, compile: compileOk }, input);
    expect(result).toMatchObject({ kind: 'proposal', status: 'partial' });
  });

  it('returns partial with the compile issues when the compile dry run fails', async () => {
    const { provider } = scriptedProvider([proposal()]);
    const result = await runArchitectPipeline({ provider, compile: compileFails }, input);
    if (result.kind !== 'proposal') throw new Error('expected a proposal');
    expect(result.status).toBe('partial');
    expect(result.validation.compileIssues).toEqual([expect.objectContaining({ code: 'resolve.missing' })]);
    expect(result.specYaml).not.toBeNull();
  });

  it('returns invalid with ai.target_not_allowed for a target outside the context', async () => {
    const ghost = proposal({ spec: { ...VALID_SPEC, spec: { ...VALID_SPEC.spec, target: 'ghost' } } });
    const { provider } = scriptedProvider([ghost]);
    const result = await runArchitectPipeline({ provider, compile: compileOk }, input);
    if (result.kind !== 'proposal') throw new Error('expected a proposal');
    expect(result.status).toBe('invalid');
    expect(result.specYaml).toBeNull();
    expect(result.validation.issues).toEqual([expect.objectContaining({ code: 'ai.target_not_allowed' })]);
  });

  it('returns invalid for a spec with an unknown field, with CloudForge-written issue messages only', async () => {
    const privileged = proposal({
      spec: {
        ...VALID_SPEC,
        spec: { ...VALID_SPEC.spec, components: [{ ...VALID_SPEC.spec.components[0], privileged: true }] },
      },
    });
    const { provider, calls } = scriptedProvider([privileged, privileged]);
    const result = await runArchitectPipeline({ provider, compile: compileOk }, input);
    if (result.kind !== 'proposal') throw new Error('expected a proposal');
    expect(result.status).toBe('invalid');
    expect(result.repairs).toBe(1);
    expect(calls).toHaveLength(2);
    expect(result.validation.issues.length).toBeGreaterThan(0);
    for (const issue of result.validation.issues) {
      expect(issue.code).toMatch(/^ai\./);
      expect(issue.message).not.toContain('privileged');
    }
  });

  it('drops evidence IDs that are not in the analysis, with a warning', async () => {
    const withEvidence = proposal({
      assumptions: [{ text: 'From the analysis.', evidence: ['E1', 'E99'] }],
    });
    const { provider } = scriptedProvider([withEvidence]);
    const result = await runArchitectPipeline({ provider, compile: compileOk }, input);
    if (result.kind !== 'proposal') throw new Error('expected a proposal');
    expect(result.proposal.assumptions[0]?.evidence).toEqual(['E1']);
    expect(result.validation.issues).toEqual([
      expect.objectContaining({ code: 'ai.evidence_unknown', severity: 'warning' }),
    ]);
  });

  it('returns provider_error with the code for a timeout', async () => {
    const { provider } = scriptedProvider([new AiProviderError('timeout', 'slow')]);
    const result = await runArchitectPipeline({ provider, compile: compileOk }, input);
    expect(result).toMatchObject({ kind: 'provider_error', code: 'timeout' });
  });
});
