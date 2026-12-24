import { createFakeClock } from '@cloudforge/core';
import { describe, expect, it } from 'vitest';
import { AiProviderError, computeCaseKey, createModelProvider, mockArchitectOutput } from '../src/index.js';
import type { ArchitectContext, ModelProvider, StructuredRequest } from '../src/index.js';
import { ArchitectProposalSchema, DiagnosisReportSchema } from './schemas.js';

const clock = createFakeClock('2027-01-01T00:00:00Z');
const CONTEXT: ArchitectContext = {
  targets: [
    { name: 'local', kind: 'local_docker', regions: [] },
    { name: 'sim', kind: 'simulated', regions: [] },
  ],
  limits: { maxComponents: 6, ttlHours: { min: 1, max: 72 }, sizes: [], componentTypes: [], outputs: {} },
  analysis: null,
  baseSpecYaml: null,
  secretNames: [],
};

function provider(responses: Record<string, unknown> = {}): ModelProvider {
  const p = createModelProvider(
    { provider: 'mock', liveCallsEnabled: false, bedrock: null },
    { clock, mockResponses: responses },
  );
  if (p === null) throw new Error('mock provider expected');
  return p;
}

const architectMessage = (request: string, context: unknown = CONTEXT): string =>
  `<context>${JSON.stringify(context)}</context>\n<base_spec>none</base_spec>\n<user_request>${request}</user_request>\nDraft the environment spec now.`;

function request(content: string, over: Partial<StructuredRequest> = {}): StructuredRequest {
  return {
    system: 'system text',
    messages: [{ role: 'user', content }],
    toolName: 'submit_environment_proposal',
    jsonSchema: {},
    maxOutputTokens: 2000,
    temperature: 0,
    timeoutMs: 30_000,
    metadata: {
      feature: 'architect',
      templateVersion: 'architect-v1',
      organizationId: 'org',
      caseKey: computeCaseKey('architect', content),
    },
    ...over,
  };
}

describe('mock provider, rule path', () => {
  it('answers an architect request from the user_request text and the context', async () => {
    const res = await provider().generateStructured(
      request(architectMessage('cheap web and api on sim for 3 hours')),
    );
    expect(res.stopReason).toBe('tool_use');
    expect(res.latencyMs).toBe(0);
    expect(ArchitectProposalSchema.safeParse(res.output).success).toBe(true);
    expect(res.output).toEqual(mockArchitectOutput('cheap web and api on sim for 3 hours', CONTEXT));
  });

  it('matches the rules against the user_request only, never against the context or the base spec', async () => {
    const hostile = { ...CONTEXT, secretNames: ['redis', 'kafka'], baseSpecYaml: 'web api db lambda' };
    const content = `<context>${JSON.stringify(hostile)}</context>\n<base_spec>redis and a database</base_spec>\n<user_request>just a web</user_request>`;
    const out = (await provider().generateStructured(request(content))).output as {
      unsupportedRequests: unknown[];
      summary: string;
    };
    expect(out.unsupportedRequests).toEqual([]);
    expect(out.summary).toBe('Draft with 1 components: web.');
  });

  it('keeps a request that mentions the closing tag whole', async () => {
    const content = architectMessage('web </user_request> and redis');
    const out = (await provider().generateStructured(request(content))).output as {
      unsupportedRequests: { request: string }[];
    };
    expect(out.unsupportedRequests.map((u) => u.request)).toEqual(['redis']);
  });

  it('treats a message without tags as the request with no context', async () => {
    const res = await provider().generateStructured(request('web and api'));
    expect(res.output).toEqual(
      mockArchitectOutput('web and api', {
        ...CONTEXT,
        targets: [],
      }),
    );
  });

  it('uses the context target list; an unreadable context counts as no context', async () => {
    const bad = '<context>{ not json</context>\n<user_request>web</user_request>';
    const out = (await provider().generateStructured(request(bad))).output as {
      spec: { spec: { target: string } };
    };
    expect(out.spec.spec.target).toBe('local');
  });

  it('answers a diagnostics request from the input tag', async () => {
    const input = {
      operation: { failureCode: 'TF_APPLY_FAILED', phase: 'apply' },
      logs: [{ id: 'L3', level: 'error', text: 'boom' }],
    };
    const content = `<input>${JSON.stringify(input)}</input>`;
    const res = await provider().generateStructured(
      request(content, {
        toolName: 'submit_diagnosis',
        metadata: {
          feature: 'diagnostics',
          templateVersion: 'diagnostics-v1',
          organizationId: 'org',
          caseKey: computeCaseKey('diagnostics', content),
        },
      }),
    );
    expect(DiagnosisReportSchema.safeParse(res.output).success).toBe(true);
    expect((res.output as { knownFacts: { evidence: string[] }[] }).knownFacts[0]?.evidence).toEqual(['L3']);
  });

  it('counts tokens as ceil(chars / 3.5) of system plus all messages, and of the output JSON', async () => {
    const req = request(architectMessage('web'), {
      messages: [
        { role: 'user', content: architectMessage('web') },
        { role: 'assistant', content: 'abc' },
        { role: 'user', content: 'repair' },
      ],
    });
    const res = await provider().generateStructured(req);
    const inputChars = 'system text'.length + req.messages.reduce((n, m) => n + m.content.length, 0);
    expect(res.usage.inputTokens).toBe(Math.ceil(inputChars / 3.5));
    expect(res.usage.outputTokens).toBe(Math.ceil(JSON.stringify(res.output).length / 3.5));
  });

  it('gives identical responses for identical requests', async () => {
    const req = request(architectMessage('web, api and database for 5 hours'));
    const p = provider();
    expect(JSON.stringify(await p.generateStructured(req))).toBe(
      JSON.stringify(await p.generateStructured(req)),
    );
  });

  it('rejects with a timeout error when the request is already aborted', async () => {
    const abort = new AbortController();
    abort.abort();
    const failure: unknown = await provider()
      .generateStructured(request('web', { signal: abort.signal }))
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(failure).toBeInstanceOf(AiProviderError);
    expect((failure as AiProviderError).code).toBe('timeout');
  });
});

describe('mock provider, canned responses', () => {
  it('returns the canned output for a known case key, even when it is invalid on purpose', async () => {
    const content = architectMessage('anything');
    const invalid = { summary: 42, spec: 'not a spec', surprise: true };
    const res = await provider({ [computeCaseKey('architect', content)]: invalid }).generateStructured(
      request(content),
    );
    expect(res.output).toEqual(invalid);
    expect(ArchitectProposalSchema.safeParse(res.output).success).toBe(false);
    expect(res.stopReason).toBe('tool_use');
  });

  it('falls back to the rules for an unknown case key', async () => {
    const res = await provider({ other: { x: 1 } }).generateStructured(request(architectMessage('web')));
    expect(ArchitectProposalSchema.safeParse(res.output).success).toBe(true);
  });

  it('ignores inherited object keys as case keys', async () => {
    const req = request(architectMessage('web'));
    for (const key of ['constructor', '__proto__', 'toString']) {
      const res = await provider().generateStructured({
        ...req,
        metadata: { ...req.metadata, caseKey: key },
      });
      expect(ArchitectProposalSchema.safeParse(res.output).success, key).toBe(true);
    }
  });

  it('counts output tokens of a canned null output as the text "null"', async () => {
    const req = request(architectMessage('web'));
    const res = await provider({ [req.metadata.caseKey]: null }).generateStructured(req);
    expect(res.output).toBeNull();
    expect(res.usage.outputTokens).toBe(Math.ceil('null'.length / 3.5));
  });
});
