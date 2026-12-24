import {
  AnalysisResultSchema,
  DEFAULT_ORG_POLICY,
  OrgPolicySettingsSchema,
  TargetConfigSchema,
} from '@cloudforge/contracts';
import type { CreateArchitectProposalRequest } from '@cloudforge/contracts';
import type { CompileInput } from '@cloudforge/compiler';
import { AppError, sha256Hex } from '@cloudforge/core';
import type { AiProposalRow, AiRequestRow, TxDb } from '@cloudforge/db';
import { appendAudit } from '@cloudforge/db';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import type { ArchitectPort, ArchitectRequest, ArchitectUsage } from '../ports/ai.js';
import { actorOf } from './audit-actor.js';
import { aiBudgetError } from './ai-budget.js';
import type { AiBudgetService, AiRequestStatus } from './ai-budget.js';
import { retryAfterError } from './ai-errors.js';

/** The prompt limit of AI.md section 4.1. Checked here, not by the schema, so the answer is 413 and not 400. */
export const MAX_PROMPT_CHARS = 4000;
const PROPOSAL_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PROVIDER_RETRY_SECONDS = 30;
const ZERO_SHA = '0'.repeat(40);

export type AiProposalView = { row: AiProposalRow; request: AiRequestRow };

export type ArchitectService = {
  /** `POST /ai/architect-proposals`. Nothing is saved as a spec or planned here. */
  propose(
    orgId: string,
    subject: AuthzSubject,
    input: CreateArchitectProposalRequest,
  ): Promise<AiProposalView>;
  /** A proposal that has expired is `NOT_FOUND`, the same as an unknown one. */
  get(orgId: string, subject: AuthzSubject, proposalId: string): Promise<AiProposalView>;
};

const notFound = (what: string): AppError => new AppError('NOT_FOUND', `${what} not found.`);

/**
 * Architect use cases (AI.md section 4): input checks, the budget check between `prepare` and `run`, and the storage
 * of the request and proposal rows. Failed calls write their request row in their own transaction and then throw.
 *
 * @see docs/specs/AI.md#41-request-flow
 */
export function createArchitectService(
  deps: ServiceDeps & { budget: AiBudgetService; port: ArchitectPort | null },
): ArchitectService {
  const { db, clock, ids, budget, port } = deps;

  /** Loads the plain data the port needs. Every id is checked against the organization and the project. */
  async function loadRequest(
    orgId: string,
    input: CreateArchitectProposalRequest,
    prompt: string,
  ): Promise<ArchitectRequest> {
    const org = db.forOrg(orgId);
    const project = await org.projects.get(input.projectId);
    if (project === null || project.archivedAt !== null) throw notFound('Project');

    let analysis: ArchitectRequest['analysis'] = null;
    let commitSha = ZERO_SHA;
    if (input.analysisId !== undefined) {
      const row = await org.analyses.get(input.analysisId);
      if (row === null || row.projectId !== project.id) throw notFound('Analysis');
      const parsed = AnalysisResultSchema.safeParse(row.result);
      if (row.status !== 'succeeded' || !parsed.success) {
        throw new AppError('CONFLICT', 'The analysis has no usable result.');
      }
      analysis = parsed.data;
      if (/^[0-9a-f]{40}$/.test(parsed.data.commitSha)) commitSha = parsed.data.commitSha;
    }

    let baseSpecYaml: string | null = null;
    if (input.baseSpecRevisionId !== undefined) {
      const revision = await org.specRevisions.get(input.baseSpecRevisionId);
      if (revision === null) throw notFound('Spec revision');
      const spec = await org.specs.get(revision.specId);
      if (spec === null || spec.projectId !== project.id) throw notFound('Spec revision');
      baseSpecYaml = revision.contentYaml;
    }

    const targets: CompileInput['target'][] = [];
    for (const t of await org.targets.list()) {
      if (!t.enabled) continue;
      const config = TargetConfigSchema.safeParse(t.config);
      if (!config.success) continue;
      targets.push({
        id: t.id,
        name: t.name,
        kind: t.kind,
        enabled: t.enabled,
        configVersion: t.configVersion,
        config: config.data,
      });
    }

    const policyRow = await org.orgPolicies.get();
    const repository = await org.repositories.get(project.repositoryId);
    return {
      organizationId: orgId,
      projectId: project.id,
      prompt,
      analysis,
      baseSpecYaml,
      targets,
      secretNames: await org.secrets.listNames('org'),
      orgPolicy: {
        version: policyRow?.version ?? 1,
        settings: policyRow === null ? DEFAULT_ORG_POLICY : OrgPolicySettingsSchema.parse(policyRow.settings),
      },
      repositoryTrustedForBuild: repository?.trustedForBuild ?? false,
      commitSha,
    };
  }

  /** One `ai_requests` row, written in its own transaction. Returns its id. */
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
        feature: 'architect',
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

  return {
    async propose(orgId, subject, input) {
      assertCan(subject, 'ai.use');
      if (port === null) throw new AppError('AI_DISABLED', 'AI features are disabled.');
      const prompt = input.prompt.trim();
      if (prompt.length > MAX_PROMPT_CHARS) {
        throw new AppError('AI_INPUT_TOO_LARGE', 'The prompt is longer than 4,000 characters.');
      }
      const actor = actorOf(subject.principal);
      const userId = actor?.kind === 'user' ? actor.userId : null;
      const request = await loadRequest(orgId, input, prompt);

      const prepared = port.prepare(request);
      if (prepared === null) {
        throw new AppError('AI_INPUT_TOO_LARGE', 'The request is too large for the input budget.');
      }
      const promptSha256 = sha256Hex(prompt);
      const base = {
        provider: prepared.provider,
        modelId: prepared.modelId,
        templateVersion: prepared.templateVersion,
        promptSha256,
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
            {
              code: 'output_invalid',
              message: 'The model output failed validation.',
              meta: { aiRequestId },
            },
          ],
        });
      }
      if (outcome.kind === 'provider_error') {
        const status: AiRequestStatus = outcome.code === 'timeout' ? 'timeout' : 'provider_error';
        await recordRequest(orgId, userId, {
          ...base,
          status,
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

      // Step 1 passed, so the request is `succeeded` whatever the proposal status is (AI.md section 4.4).
      const now = clock.now();
      const stored = await db.withTransaction(async (tx: TxDb) => {
        const aiRequestId = await budget.record(tx, {
          organizationId: orgId,
          userId,
          feature: 'architect',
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
          promptSha256,
        });
        const row = await tx.forOrg(orgId).aiProposals.insert({
          id: ids.newId(),
          projectId: request.projectId,
          aiRequestId,
          status: outcome.status,
          promptSha256,
          proposal: outcome.proposal,
          specYaml: outcome.specYaml,
          validation: outcome.validation,
          createdByUserId: userId,
          createdAt: now,
          expiresAt: new Date(now.getTime() + PROPOSAL_TTL_MS),
        });
        await appendAudit(tx, {
          organizationId: orgId,
          actor: actor === null ? { type: 'system', id: null } : { type: actor.kind, id: actorId(actor) },
          action: 'ai.proposal_requested',
          target: { kind: 'ai_proposal', id: row.id },
          outcome: 'success',
          metadata: {
            proposalId: row.id,
            aiRequestId,
            provider: outcome.provider,
            modelId: outcome.modelId,
            status: outcome.status,
          },
        });
        return { row, aiRequestId };
      });
      const requestRow = await db.forOrg(orgId).aiRequests.get(stored.aiRequestId);
      if (requestRow === null) throw new AppError('INTERNAL', 'The request row is missing.');
      return { row: stored.row, request: requestRow };
    },

    async get(orgId, subject, proposalId) {
      assertCan(subject, 'projects.read');
      const org = db.forOrg(orgId);
      const row = await org.aiProposals.get(proposalId);
      if (row === null || row.expiresAt.getTime() <= clock.now().getTime()) throw notFound('AI proposal');
      const request = await org.aiRequests.get(row.aiRequestId);
      if (request === null) throw new AppError('INTERNAL', 'The request row is missing.');
      return { row, request };
    },
  };
}

/** The id an audit row records for an actor. */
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
