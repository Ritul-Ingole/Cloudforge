import { AiProviderError, createMockProvider } from '@cloudforge/ai';
import type { ModelProvider } from '@cloudforge/ai';
import { createAiBudgetService } from '@cloudforge/application';
import {
  AiDiagnosisDtoSchema,
  DEFAULT_ORG_POLICY,
  DIAGNOSIS_DISCLAIMER,
  ErrorEnvelopeSchema,
} from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { expectNoSideEffects } from '@cloudforge/test-utils';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { recording, scripted } from './helpers/architect.js';
import type { Recorded } from './helpers/architect.js';
import { createHarness, setupOrg } from './helpers/people.js';

/**
 * `POST` and `GET /operations/{id}/diagnoses` over HTTP (AI.md section 5, API.md section 11), with the real service,
 * port, adapter and pipeline. Only the provider is replaced by a recording or scripted one.
 */

const active: { current: ModelProvider | null } = { current: null };
const switchable: ModelProvider = {
  id: 'mock',
  modelId: null,
  generateStructured(req) {
    if (active.current === null) throw new Error('no provider selected for this test');
    return active.current.generateStructured(req);
  },
};
function use(rec: Recorded) {
  active.current = rec.provider;
  return rec.calls;
}

const h = await createHarness({ AI_PROVIDER: 'mock' }, { overrides: () => ({ modelProvider: switchable }) });
const off = await createHarness({ AI_PROVIDER: 'disabled' });
afterAll(async () => {
  await h.close();
  await off.close();
});

const errorOf = (res: Response) => ErrorEnvelopeSchema.parse(res.body).error;
const rows = async (sql: string, params: unknown[]) =>
  h.deps.db.raw.query<Record<string, unknown>>(sql, params);
const t = await setupOrg(h, 'dg');
const base = (orgId: string, operationId: string) => `/v1/orgs/${orgId}/operations/${operationId}/diagnoses`;

type Line = { level: 'debug' | 'info' | 'warn' | 'error'; message: string; attempt?: number };

/** An operation of the organization with log lines (seq 1, 2, 3 ...). */
async function operation(
  o: {
    orgId?: string;
    status?: 'failed' | 'outcome_unknown' | 'succeeded' | 'running' | 'queued';
    lines?: Line[];
  } = {},
): Promise<string> {
  const orgId = o.orgId ?? t.org.id;
  const id = newId();
  const lines = o.lines ?? [
    { level: 'info', message: 'starting health checks' },
    { level: 'warn', message: 'api: connection refused 127.0.0.1:49162' },
  ];
  await h.td.db.operation.create({
    data: {
      id,
      organizationId: orgId,
      type: 'apply',
      status: o.status ?? 'failed',
      phase: 'verify_health',
      requestedBy: 'system:test',
      maxAttempts: 3,
      attemptCount: 1,
      failureCode: 'HEALTH_CHECK_FAILED',
      failureClass: 'non_retryable',
      failureMessage: 'Health checks did not pass.',
      correlationId: newId(),
    },
  });
  await h.td.db.operationLogLine.createMany({
    data: lines.map((l, i) => ({
      organizationId: orgId,
      operationId: id,
      attemptNumber: l.attempt ?? 1,
      seq: i + 1,
      ts: new Date(Date.UTC(2027, 0, 1, 0, 0, i)),
      level: l.level,
      phase: 'verify_health',
      message: l.message,
    })),
  });
  return id;
}

const post = (operationId: string, who = t.developer) => who.agent.call('post', base(t.org.id, operationId));

const goodReport = (evidence: string[]) => ({
  summary: 'The health check failed.',
  knownFacts: [{ text: 'The api refused the connection.', evidence }],
  hypotheses: [
    {
      title: 'The api did not start',
      explanation: 'Nothing listens on the port.',
      likelihood: 'medium',
      evidence,
      suggestedChecks: ['Check the api container log.'],
    },
  ],
  suggestedActions: [{ kind: 'check_logs', description: 'Read the log.' }],
});

describe('POST /operations/{id}/diagnoses', () => {
  it('stores a mock diagnosis with the disclaimer, one request row and one audit row', async () => {
    use(recording(createMockProvider({})));
    const operationId = await operation();
    const res = await post(operationId);
    expect(res.status).toBe(201);
    const body = AiDiagnosisDtoSchema.parse(res.body);
    expect(body.disclaimer).toBe(DIAGNOSIS_DISCLAIMER);
    expect(body.disclaimer).toBe('Advisory only — not a verified diagnosis.');
    expect(body).toMatchObject({ operationId, provider: 'mock', modelId: null });
    // The mock cites the first warn or error line: seq 2.
    expect(body.report.hypotheses[0]?.evidence).toEqual(['L2']);

    const stored = await rows(
      'SELECT report, expires_at, created_at FROM ai_diagnoses WHERE operation_id = $1::uuid',
      [operationId],
    );
    expect(stored).toHaveLength(1);
    const requests = await rows(
      "SELECT feature, status, prompt_template_version FROM ai_requests WHERE organization_id = $1::uuid AND feature = 'diagnostics'",
      [t.org.id],
    );
    expect(requests.at(-1)).toMatchObject({
      feature: 'diagnostics',
      status: 'succeeded',
      prompt_template_version: 'diagnostics-v1',
    });
    const audit = await rows(
      "SELECT metadata FROM audit_events WHERE organization_id = $1::uuid AND action = 'ai.diagnosis_requested'",
      [t.org.id],
    );
    expect(Object.keys(audit.at(-1)?.metadata as Record<string, unknown>).sort()).toEqual([
      'aiRequestId',
      'diagnosisId',
      'modelId',
      'operationId',
      'provider',
      'status',
    ]);
  });

  it('is advisory: it changes no operation, plan or environment row', async () => {
    use(recording(createMockProvider({})));
    const operationId = await operation();
    const before = await h.td.db.operation.findUnique({ where: { id: operationId } });
    await expectNoSideEffects(
      h.td.db,
      [
        'operations',
        'operation_attempts',
        'operation_log_lines',
        'environments',
        'plans',
        'execution_plans',
        'approvals',
        'resources',
        'artifacts',
      ],
      async () => {
        const res = await post(operationId);
        expect(res.status).toBe(201);
      },
    );
    const after = await h.td.db.operation.findUnique({ where: { id: operationId } });
    expect(after).toEqual(before);
  });

  it('diagnoses an operation with outcome_unknown', async () => {
    use(recording(createMockProvider({})));
    const res = await post(await operation({ status: 'outcome_unknown' }));
    expect(res.status).toBe(201);
  });

  it.each(['succeeded', 'running', 'queued'] as const)(
    'answers 409 CONFLICT with operation_not_diagnosable for a %s operation, with no provider call',
    async (status) => {
      const calls = use(recording(createMockProvider({})));
      const res = await post(await operation({ status }));
      expect(res.status).toBe(409);
      expect(errorOf(res).code).toBe('CONFLICT');
      expect(errorOf(res).details?.[0]?.code).toBe('operation_not_diagnosable');
      expect(calls).toHaveLength(0);
    },
  );

  it('answers 404 for an operation of another organization, and for an unknown id', async () => {
    use(recording(createMockProvider({})));
    const foreign = await operation({ orgId: t.otherOrg.id });
    expect((await post(foreign)).status).toBe(404);
    expect((await post(newId())).status).toBe(404);
  });

  it('answers 401 without a session, 403 FORBIDDEN for a viewer (no ai.use) and 404 for a stranger', async () => {
    use(recording(createMockProvider({})));
    const operationId = await operation();
    const anonymous = await request(h.app).post(base(t.org.id, operationId));
    expect(anonymous.status).toBe(401);
    const viewer = await post(operationId, t.viewer);
    expect(viewer.status).toBe(403);
    expect(errorOf(viewer).code).toBe('FORBIDDEN');
    expect((await post(operationId, t.stranger)).status).toBe(404);
  });

  it('T-AI-06 sends the provider no password, token, authorization header or URL credential', async () => {
    const calls = use(recording(createMockProvider({})));
    const operationId = await operation({
      lines: [
        { level: 'info', message: 'applying with password=hunter2' },
        { level: 'info', message: 'db url postgres://u:p@h:5432/app ready' },
        { level: 'info', message: 'Authorization: Bearer abcdef0123456789' },
        { level: 'info', message: 'refresh token tk-0000-secret-value issued' },
        { level: 'error', message: 'api: connection refused 127.0.0.1:49162' },
        { level: 'error', message: 'attempt 2 line must not appear', attempt: 2 },
      ],
    });
    const res = await post(operationId);
    expect(res.status).toBe(201);
    const sent = calls.map((c) => c.system + c.messages.map((m) => m.content).join('\n')).join('\n');
    expect(sent).not.toMatch(/hunter2|u:p@h|abcdef0123456789|tk-0000|Authorization/i);
    expect(sent).not.toContain('attempt 2 line must not appear');
    expect(sent).toContain('postgres://[REDACTED]@h:5432/app ready');
    expect(sent).toContain('connection refused 127.0.0.1:49162');
    expect(sent).not.toContain(t.owner.agent.email);
    expect(sent).not.toContain(t.developer.agent.email);
  });

  it('T-AI-08 drops invented evidence and keeps the summary: all hypotheses gone gives an empty list', async () => {
    use(scripted([goodReport(['L777', 'F:operation.secret'])]));
    const res = await post(await operation());
    expect(res.status).toBe(201);
    const body = AiDiagnosisDtoSchema.parse(res.body);
    expect(body.report.summary).toBe('The health check failed.');
    expect(body.report.hypotheses).toEqual([]);
    expect(body.report.knownFacts).toEqual([]);
    expect(body.report.suggestedActions).toHaveLength(1);
  });

  it('repairs once: an invalid first answer and a valid second one give 201 with two provider calls', async () => {
    const calls = use(scripted([{ summary: 1 }, goodReport(['L2'])]));
    const res = await post(await operation());
    expect(res.status).toBe(201);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.messages.at(-1)?.content).toContain('submit_diagnosis');
  });

  it('answers 502 AI_OUTPUT_INVALID after two invalid answers, with exactly two calls and no diagnosis row', async () => {
    const calls = use(scripted([{ summary: 1 }]));
    const operationId = await operation();
    const res = await post(operationId);
    expect(res.status).toBe(502);
    expect(errorOf(res).code).toBe('AI_OUTPUT_INVALID');
    expect(calls).toHaveLength(2);
    expect(
      await rows('SELECT id FROM ai_diagnoses WHERE operation_id = $1::uuid', [operationId]),
    ).toHaveLength(0);
    const invalid = await rows(
      "SELECT id FROM ai_requests WHERE organization_id = $1::uuid AND feature = 'diagnostics' AND status = 'invalid_output'",
      [t.org.id],
    );
    expect(invalid.length).toBeGreaterThan(0);
  });

  it('answers 503 with Retry-After 30 for a throttled provider', async () => {
    use(scripted([new AiProviderError('throttled', 'busy')]));
    const res = await post(await operation());
    expect(res.status).toBe(503);
    expect(errorOf(res).code).toBe('AI_PROVIDER_UNAVAILABLE');
    expect(res.headers['retry-after']).toBe('30');
  });

  it('answers 429 with Retry-After when the hourly limit is used up, with no provider call', async () => {
    const b = await setupOrg(h, 'dg-budget');
    const budget = createAiBudgetService({
      db: h.deps.db,
      clock: h.clock,
      ids: { newId },
      ai: { provider: 'mock', maxDailyCostUsd: '1.00', priceInputPer1kUsd: '0', priceOutputPer1kUsd: '0' },
    });
    for (let i = 0; i < 20; i += 1) {
      await h.deps.db.withTransaction((tx) =>
        budget.record(tx, {
          organizationId: b.org.id,
          userId: b.developer.id,
          feature: 'diagnostics',
          provider: 'mock',
          modelId: null,
          templateVersion: 'diagnostics-v1',
          status: 'succeeded',
          inputTokens: 0,
          outputTokens: 0,
          latencyMs: 0,
          estimatedCostUsd: '0',
          promptSha256: 'e'.repeat(64),
        }),
      );
    }
    const calls = use(recording(createMockProvider({})));
    const operationId = await operation({ orgId: b.org.id });
    const res = await b.developer.agent.call('post', base(b.org.id, operationId));
    expect(res.status).toBe(429);
    expect(errorOf(res).code).toBe('AI_BUDGET_EXCEEDED');
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(calls).toHaveLength(0);
  });
});

describe('idempotency of the diagnosis request', () => {
  it('replays the stored 201 with one provider call for the same Idempotency-Key', async () => {
    const calls = use(recording(createMockProvider({})));
    const operationId = await operation();
    const key = `diag-${newId().slice(0, 12)}`;
    const first = await post(operationId).set('Idempotency-Key', key);
    const second = await post(operationId).set('Idempotency-Key', key);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(calls).toHaveLength(1);
    expect(
      await rows('SELECT id FROM ai_diagnoses WHERE operation_id = $1::uuid', [operationId]),
    ).toHaveLength(1);
  });

  it('answers 422 IDEMPOTENCY_KEY_REUSED when the key is used for another request', async () => {
    use(recording(createMockProvider({})));
    const key = `diag-${newId().slice(0, 12)}`;
    const first = await post(await operation()).set('Idempotency-Key', key);
    expect(first.status).toBe(201);
    const other = await post(await operation()).set('Idempotency-Key', key);
    expect(other.status).toBe(422);
    expect(errorOf(other).code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});

describe('GET /operations/{id}/diagnoses', () => {
  it('lists the diagnoses newest first', async () => {
    use(recording(createMockProvider({})));
    const operationId = await operation();
    const a = AiDiagnosisDtoSchema.parse((await post(operationId)).body);
    h.clock.advance(1000);
    const b = AiDiagnosisDtoSchema.parse((await post(operationId)).body);
    const res = await t.viewer.agent.call('get', base(t.org.id, operationId));
    expect(res.status).toBe(200);
    const list = (res.body as unknown[]).map((x) => AiDiagnosisDtoSchema.parse(x));
    expect(list.map((d) => d.id)).toEqual([b.id, a.id]);
    expect(list.every((d) => d.disclaimer === DIAGNOSIS_DISCLAIMER)).toBe(true);
  });

  it('hides a diagnosis that expired', async () => {
    use(recording(createMockProvider({})));
    const operationId = await operation();
    const made = AiDiagnosisDtoSchema.parse((await post(operationId)).body);
    await h.td.db.aiDiagnosis.update({
      where: { organizationId_id: { organizationId: t.org.id, id: made.id } },
      data: { expiresAt: new Date(h.clock.now().getTime() - 1000) },
    });
    const res = await t.developer.agent.call('get', base(t.org.id, operationId));
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it('answers 404 for an operation of another organization', async () => {
    const foreign = await operation({ orgId: t.otherOrg.id });
    expect((await t.developer.agent.call('get', base(t.org.id, foreign))).status).toBe(404);
  });
});

describe('AI_DISABLED for the diagnosis endpoints', () => {
  it('answers 403 AI_DISABLED after authentication and permission when the deployment has no provider', async () => {
    const o = await setupOrg(off, 'dg-off');
    const path = base(o.org.id, newId());
    for (const method of ['post', 'get'] as const) {
      const res = await o.developer.agent.call(method, path);
      expect(res.status).toBe(403);
      expect(errorOf(res).code).toBe('AI_DISABLED');
    }
    expect((await request(off.app).post(path)).status).toBe(401);
    const viewerPost = await o.viewer.agent.call('post', path);
    expect(errorOf(viewerPost).code).toBe('FORBIDDEN');
    expect((await o.stranger.agent.call('get', path)).status).toBe(404);
  });

  it('answers AI_DISABLED for an organization that turned AI off, and not for another one', async () => {
    use(recording(createMockProvider({})));
    const a = await setupOrg(h, 'dg-pol-a');
    const b = await setupOrg(h, 'dg-pol-b');
    const policy = await a.owner.agent.call('get', `/v1/orgs/${a.org.id}/policy`);
    const put = await a.owner.agent
      .call('put', `/v1/orgs/${a.org.id}/policy`, {
        settings: { ...DEFAULT_ORG_POLICY, ai: { ...DEFAULT_ORG_POLICY.ai, enabled: false } },
      })
      .set('If-Match', String(policy.headers['etag']));
    expect(put.status).toBe(200);
    const opA = await operation({ orgId: a.org.id });
    const opB = await operation({ orgId: b.org.id });
    for (const method of ['post', 'get'] as const) {
      const res = await a.developer.agent.call(method, base(a.org.id, opA));
      expect(res.status).toBe(403);
      expect(errorOf(res).code).toBe('AI_DISABLED');
    }
    expect((await b.developer.agent.call('post', base(b.org.id, opB))).status).toBe(201);
    expect((await b.developer.agent.call('get', base(b.org.id, opB))).status).toBe(200);
  });
});
