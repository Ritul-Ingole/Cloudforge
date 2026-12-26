import { specToYaml } from '@cloudforge/spec';
import type { CompileInput, CompileResult } from '@cloudforge/compiler';
import { describe, expect, it } from 'vitest';
import { buildArchitectContext, runArchitectPipeline } from '../../src/index.js';
import type { ModelProvider, StructuredRequest, StructuredResponse } from '../../src/index.js';
import { HIDDEN_VALUE } from '../../src/architect/redact.js';

const VALUE = 'cf-test-secret-value-91ab';
const OTHER = 'cf-test-secret-other-55cd';
const COMMENT = 'cf-test-secret-comment-77ef';

type Env = Record<string, { value: string }>;
const spec = (env: Env, name = 'api', description?: string) => ({
  apiVersion: 'cloudforge.dev/v1' as const,
  kind: 'EnvironmentSpec' as const,
  metadata: { name: 'demo', ...(description === undefined ? {} : { description }) },
  spec: {
    target: 'sim',
    components: [{ name, type: 'container-service' as const, build: { context: 'api' }, port: 8080, env }],
  },
});
const BASE = `# ${COMMENT}\n${specToYaml(spec({ API_TOKEN: { value: VALUE }, MODE: { value: OTHER } }))}`;
const hidden = { value: HIDDEN_VALUE };

const compileOk = (() => ({
  ok: true,
  status: 'feasible',
  document: { issues: [], selected: { policy: [] } },
})) as unknown as (input: CompileInput) => CompileResult;

async function run(outputs: unknown[], baseSpecYaml = BASE) {
  const calls: StructuredRequest[] = [];
  const provider: ModelProvider = {
    id: 'mock',
    modelId: null,
    generateStructured(req): Promise<StructuredResponse> {
      calls.push(req);
      return Promise.resolve({
        output: {
          summary: 'ok',
          spec: outputs[Math.min(calls.length, outputs.length) - 1],
          assumptions: [],
          questions: [],
          unsupportedRequests: [],
          confidence: 'high',
        },
        usage: { inputTokens: 1, outputTokens: 1 },
        latencyMs: 1,
        stopReason: 'tool_use',
      });
    },
  };
  const context = buildArchitectContext({
    targets: [{ name: 'sim', kind: 'simulated' }],
    analysis: null,
    baseSpecYaml,
    secretNames: [],
  });
  const result = await runArchitectPipeline(
    { provider, compile: compileOk },
    {
      organizationId: '11111111-1111-4111-8111-111111111111',
      prompt: 'keep it',
      context,
      baseSpecYaml,
      evidenceIds: [],
      compileInputFor: () => ({}) as CompileInput,
    },
  );
  if (result.kind !== 'proposal') throw new Error(result.kind);
  return { result, calls };
}

describe('base spec env values never reach the model', () => {
  it('sends no value and no comment in any request, including the repair request', async () => {
    const { result, calls } = await run([{ nope: true }, spec({ API_TOKEN: hidden, MODE: hidden })]);
    expect(result.repairs).toBe(1);
    expect(calls).toHaveLength(2);
    const sent = JSON.stringify(calls);
    for (const text of [VALUE, OTHER, COMMENT]) expect(sent).not.toContain(text);
    // Both copies of the base spec carry the placeholder.
    const user = calls[0]?.messages[0]?.content ?? '';
    for (const tag of ['context', 'base_spec']) {
      expect(new RegExp(`<${tag}>[\\s\\S]*${HIDDEN_VALUE}[\\s\\S]*</${tag}>`).test(user)).toBe(true);
    }
  });

  it('restores values at the same component and key; the proposal keeps the placeholders', async () => {
    const { result } = await run([spec({ MODE: hidden, API_TOKEN: hidden })]);
    expect(result.status).toBe('valid');
    expect(result.specYaml).toContain(VALUE);
    expect(result.specYaml).toContain(OTHER);
    expect(result.specYaml).not.toContain(HIDDEN_VALUE);
    expect(JSON.stringify(result.proposal.spec)).not.toContain(VALUE);
    expect(JSON.stringify(result.proposal.spec)).toContain(HIDDEN_VALUE);
  });

  it('leaves a changed value as the model wrote it and does not bring back a removed one', async () => {
    const { result } = await run([spec({ MODE: { value: 'changed' } })]);
    expect(result.status).toBe('valid');
    expect(result.specYaml).toContain('changed');
    expect(result.specYaml).not.toContain(VALUE);
    expect(result.specYaml).not.toContain(OTHER);
  });

  it.each([
    ['moved to another key', spec({ RENAMED: hidden }), '/spec/spec/components/0/env/RENAMED/value'],
    [
      'on a renamed component',
      spec({ API_TOKEN: hidden }, 'web'),
      '/spec/spec/components/0/env/API_TOKEN/value',
    ],
    ['inside another string', spec({}, 'api', `was ${HIDDEN_VALUE}`), '/spec/metadata/description'],
    [
      'inside a longer value',
      spec({ MODE: { value: `x-${HIDDEN_VALUE}` } }),
      '/spec/spec/components/0/env/MODE/value',
    ],
  ])('is invalid with no YAML when a placeholder is %s', async (_name, output, path) => {
    const { result } = await run([output]);
    expect(result.status).toBe('invalid');
    expect(result.specYaml).toBeNull();
    expect(result.validation.issues).toContainEqual(
      expect.objectContaining({ code: 'ai.hidden_value_unresolved', path }),
    );
  });

  it('sends nothing of an unreadable base spec and warns', async () => {
    const { result, calls } = await run([spec({})], `not: [valid\n# ${COMMENT}\nvalue: ${VALUE}`);
    const sent = JSON.stringify(calls);
    for (const text of [VALUE, COMMENT, 'not: [valid']) expect(sent).not.toContain(text);
    expect(calls[0]?.messages[0]?.content).toContain('<base_spec>none</base_spec>');
    expect(result.validation.issues).toContainEqual(
      expect.objectContaining({ code: 'ai.base_spec_omitted', severity: 'warning' }),
    );
  });
});
