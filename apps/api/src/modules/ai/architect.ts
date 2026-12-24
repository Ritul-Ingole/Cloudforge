import type { AiBudgetService, AiProposalView, ArchitectService } from '@cloudforge/application';
import type { AiProposalDto, ArchitectProposal, CreateArchitectProposalRequest } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { ModelProvider } from '@cloudforge/ai';
import type { Response } from 'express';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { assertAiEnabled } from './usage.js';

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

/** `AiProposalDto` of API.md section 11. */
export function toAiProposalDto(view: AiProposalView): AiProposalDto {
  const { row, request } = view;
  return {
    id: row.id,
    projectId: row.projectId,
    status: row.status,
    proposal: row.proposal as ArchitectProposal,
    specYaml: row.specYaml,
    validation: row.validation as AiProposalDto['validation'],
    provider: request.provider,
    modelId: request.modelId,
    promptTemplateVersion: request.promptTemplateVersion,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  };
}

/** `POST /v1/orgs/{orgId}/ai/architect-proposals`. Authentication and `ai.use` run first (route), then `AI_DISABLED`. */
export function createArchitectProposal(
  provider: ModelProvider | null,
  budget: AiBudgetService,
  architect: ArchitectService,
  authz: Authorizer,
) {
  return async (req: TypedRequest<CreateArchitectProposalRequest, unknown>, res: Response): Promise<void> => {
    const id = orgId(req);
    await assertAiEnabled(provider, budget, id);
    const view = await authz.guard(req, 'ai.use', async () =>
      architect.propose(id, await authz.subject(req), req.body),
    );
    respond(res, 201, toAiProposalDto(view));
  };
}

/** `GET /v1/orgs/{orgId}/ai/architect-proposals/{proposalId}`. Permission `projects.read`; AI_DISABLED comes after it. */
export function getArchitectProposal(
  provider: ModelProvider | null,
  budget: AiBudgetService,
  architect: ArchitectService,
  authz: Authorizer,
) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const proposalId = pathUuid(req.params['proposalId'], 'proposalId');
    await assertAiEnabled(provider, budget, orgId(req));
    const view = await architect.get(orgId(req), await authz.subject(req), proposalId);
    respond(res, 200, toAiProposalDto(view));
  };
}
