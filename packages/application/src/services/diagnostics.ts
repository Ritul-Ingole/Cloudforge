import { DIAGNOSIS_DISCLAIMER } from '@cloudforge/contracts';
import { AppError, sha256Hex } from '@cloudforge/core';
import type { AiDiagnosisRow, AiRequestRow, TxDb } from '@cloudforge/db';
import { appendAudit } from '@cloudforge/db';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import type { ArchitectUsage, DiagnosticsPort, DiagnosticsRequest } from '../ports/ai.js';
import { aiBudgetError } from './ai-budget.js';
import type { AiBudgetService, AiRequestStatus } from './ai-budget.js';
import { retryAfterError } from './ai-errors.js';
import { actorOf } from './audit-actor.js';

const DIAGNOSIS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PROVIDER_RETRY_SECONDS = 30;
const MAX_LOG_LINES = 200;
const LIST_LIMIT = 20;
const DIAGNOSABLE = ['failed', 'outcome_unknown'];

export type AiDiagnosisView = { row: AiDiagnosisRow; request: AiRequestRow; disclaimer: string };

export type DiagnosticsService = {
  /** Advisory only: it stores a report and changes nothing else. */
  create(orgId: string, subject: AuthzSubject, operationId: string): Promise<AiDiagnosisView>;
  /** Newest first, without the diagnoses that expired. */
  list(orgId: string, subject: AuthzSubject, operationId: string): Promise<AiDiagnosisView[]>;
};

const notFound = (what: string): AppError => new AppError('NOT_FOUND', `${what} not found.`);

type PlanSummary = NonNullable<DiagnosticsRequest['plan']>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** The components and the change count of a stored plan document, or null when it is not a full plan document. */
export function summarizePlan(document: unknown): { plan: PlanSummary; targetKind: string | null } | null {
  if (!isRecord(document) || !isRecord(document['graph']) || !isRecord(document['selected'])) return null;
  const nodes = document['graph']['nodes'];
  const ir = document['selected']['ir'];
  const inputs = document['inputs'];
  if (!Array.isArray(nodes) || !isRecord(ir) || !isRecord(inputs)) return null;
  const components: PlanSummary['components'] = [];
  for (const node of nodes) {
    if (!isRecord(node)) continue;
    components.push({
      name: String(node['id']),
      type: String(node['type']),
      port: typeof node['port'] === 'number' ? node['port'] : 0,
      expose: String(node['expose']),
      size: String(node['size']),
    });
  }
  const instances = Array.isArray(ir['moduleInstances']) ? ir['moduleInstances'].length : 0;
  const action = inputs['action'] === 'update' ? 'update' : 'create';
  return {
    plan: { components, changeCounts: { [action]: instances } },
    targetKind: typeof inputs['targetKind'] === 'string' ? inputs['targetKind'] : null,
  };
}

/**
 * Failure diagnosis (AI.md section 5): loads the operation, its plan and the last lines of the failed attempt, checks
 * the budget between `prepare` and `run`, and stores the report. Failed calls write their `ai_requests` row in their
 * own transaction and then throw. A diagnosis never changes an operation, a plan or an environment.
 *
 * @see docs/specs/AI.md#5-diagnostics
 */
export function createDiagnosticsService(
  deps: ServiceDeps & { budget: AiBudgetService; port: DiagnosticsPort | null },
): DiagnosticsService {
  const { db, clock, ids, budget, port } = deps;

  async function recordRequest(
    orgId: string,
    userId: string | null,
    fields: {
      provider: string;
      modelId: string | null;
      templateVersion: string;
      status: AiRequestStatus;
      usage: ArchitectUsage;
      latencyMs: number;
      promptSha256: string;
    },
  ): Promise<string> {
    const estimatedCostUsd = budget.estimateCostUsd(
      fields.provider,
      fields.usage.inputTokens,
      fields.usage.outputTokens,
    );
    return db.withTransaction((tx) =>
      budget.record(tx, {
        organizationId: orgId,
        userId,
        feature: 'diagnostics',
        provider: fields.provider,
        modelId: fields.modelId,
        templateVersion: fields.templateVersion,
        status: fields.status,
        inputTokens: fields.usage.inputTokens,
        outputTokens: fields.usage.outputTokens,
        latencyMs: fields.latencyMs,
        estimatedCostUsd,
        promptSha256: fields.promptSha256,
      }),
    );
  }

  async function view(orgId: string, row: AiDiagnosisRow): Promise<AiDiagnosisView> {
    const request = await db.forOrg(orgId).aiRequests.get(row.aiRequestId);
    if (request === null) throw new AppError('INTERNAL', 'The request row is missing.');
    return { row, request, disclaimer: DIAGNOSIS_DISCLAIMER };
  }

  return {
    async create(orgId, subject, operationId) {
      assertCan(subject, 'ai.use');
      assertCan(subject, 'operations.read');
      if (port === null) throw new AppError('AI_DISABLED', 'AI features are disabled.');
      const org = db.forOrg(orgId);
      const operation = await org.operations.get(operationId);
      if (operation === null) throw notFound('Operation');
      if (!DIAGNOSABLE.includes(operation.status)) {
        throw new AppError('CONFLICT', 'Only a failed operation can be diagnosed.', {
          details: [
            {
              path: '/status',
              code: 'operation_not_diagnosable',
              message: 'The operation is not failed or outcome_unknown.',
              meta: { status: operation.status },
            },
          ],
        });
      }

      const planRow = operation.planId === null ? null : await org.plans.get(operation.planId);
      const summary = planRow === null ? null : summarizePlan(planRow.document);
      let targetKind = summary?.targetKind ?? null;
      if (targetKind === null && operation.environmentId !== null) {
        const environment = await org.environments.get(operation.environmentId);
        const target = environment === null ? null : await org.targets.get(environment.targetId);
        targetKind = target?.kind ?? null;
      }
      const attempt = Math.max(operation.attemptCount, 1);
      const lines = await org.operationLogs.tail(operation.id, attempt, MAX_LOG_LINES);
      const request: DiagnosticsRequest = {
        organizationId: orgId,
        operation: {
          type: operation.type,
          phase: operation.phase,
          failureCode: operation.failureCode,
          failureClass: operation.failureClass,
        },
        attempt,
        targetKind,
        plan: summary?.plan ?? null,
        logLines: lines.map((l) => ({ seq: l.seq, level: l.level, phase: l.phase, message: l.message })),
      };

      const actor = actorOf(subject.principal);
      const userId = actor?.kind === 'user' ? actor.userId : null;
      const prepared = port.prepare(request);
      if (prepared === null) {
        throw new AppError('AI_INPUT_TOO_LARGE', 'The diagnosis input is too large for the input budget.');
      }
      const base = {
        provider: prepared.provider,
        modelId: prepared.modelId,
        templateVersion: prepared.templateVersion,
        promptSha256: sha256Hex(`${operation.id}:${String(attempt)}`),
      };

      const check = await budget.check(orgId, prepared.estimatedInputTokens);
      if (!check.ok) {
        await recordRequest(orgId, userId, {
          ...base,
          status: 'rejected_budget',
          usage: { inputTokens: 0, outputTokens: 0 },
          latencyMs: 0,
        });
        throw aiBudgetError(check);
      }

      const outcome = await port.run(request);
      if (outcome.kind === 'invalid_output') {
        const aiRequestId = await recordRequest(orgId, userId, {
          ...base,
          status: 'invalid_output',
          usage: outcome.usage,
          latencyMs: outcome.latencyMs,
        });
        throw new AppError('AI_OUTPUT_INVALID', 'The model output was invalid after one repair.', {
          details: [
            { code: 'output_invalid', message: 'The model output failed validation.', meta: { aiRequestId } },
          ],
        });
      }
      if (outcome.kind === 'provider_error') {
        await recordRequest(orgId, userId, {
          ...base,
          status: outcome.code === 'timeout' ? 'timeout' : 'provider_error',
          usage: outcome.usage,
          latencyMs: outcome.latencyMs,
        });
        if (outcome.code === 'throttled') {
          throw retryAfterError({
            code: 'AI_PROVIDER_UNAVAILABLE',
            message: `The AI provider is busy. Try again in ${String(PROVIDER_RETRY_SECONDS)} seconds.`,
            path: 'provider',
            detailCode: 'throttled',
            detailMessage: 'The provider throttled the request.',
            retryAfterSeconds: PROVIDER_RETRY_SECONDS,
          });
        }
        throw new AppError('AI_PROVIDER_UNAVAILABLE', 'The AI provider is not available.');
      }

      const now = clock.now();
      const stored = await db.withTransaction(async (tx: TxDb) => {
        const aiRequestId = await budget.record(tx, {
          organizationId: orgId,
          userId,
          feature: 'diagnostics',
          provider: outcome.provider,
          modelId: outcome.modelId,
          templateVersion: prepared.templateVersion,
          status: 'succeeded',
          inputTokens: outcome.usage.inputTokens,
          outputTokens: outcome.usage.outputTokens,
          latencyMs: outcome.latencyMs,
          estimatedCostUsd: budget.estimateCostUsd(
            outcome.provider,
            outcome.usage.inputTokens,
            outcome.usage.outputTokens,
          ),
          promptSha256: base.promptSha256,
        });
        const row = await tx.forOrg(orgId).aiDiagnoses.insert({
          id: ids.newId(),
          operationId: operation.id,
          aiRequestId,
          report: outcome.report,
          createdByUserId: userId,
          createdAt: now,
          expiresAt: new Date(now.getTime() + DIAGNOSIS_TTL_MS),
        });
        await appendAudit(tx, {
          organizationId: orgId,
          actor: actor === null ? { type: 'system', id: null } : { type: actor.kind, id: actorId(actor) },
          action: 'ai.diagnosis_requested',
          target: { kind: 'ai_diagnosis', id: row.id },
          outcome: 'success',
          metadata: {
            diagnosisId: row.id,
            operationId: operation.id,
            aiRequestId,
            provider: outcome.provider,
            modelId: outcome.modelId,
            status: 'succeeded',
          },
        });
        return row;
      });
      return view(orgId, stored);
    },

    async list(orgId, subject, operationId) {
      assertCan(subject, 'operations.read');
      const org = db.forOrg(orgId);
      if ((await org.operations.get(operationId)) === null) throw notFound('Operation');
      const rows = await org.aiDiagnoses.listByOperation(operationId, clock.now(), LIST_LIMIT);
      return Promise.all(rows.map((row) => view(orgId, row)));
    },
  };
}

function actorId(
  actor:
    | { kind: 'user'; userId: string }
    | { kind: 'api_key'; apiKeyId: string }
    | { kind: 'system'; name: string },
): string {
  if (actor.kind === 'user') return actor.userId;
  if (actor.kind === 'api_key') return actor.apiKeyId;
  return actor.name;
}
