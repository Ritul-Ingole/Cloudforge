import type { AiBudgetService, AiDiagnosisView, DiagnosticsService } from '@cloudforge/application';
import type { AiDiagnosisDto, DiagnosisReport } from '@cloudforge/contracts';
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

/** `AiDiagnosisDto` of API.md section 11, with the disclaimer the service adds. */
export function toAiDiagnosisDto(view: AiDiagnosisView): AiDiagnosisDto {
  const { row, request } = view;
  return {
    id: row.id,
    operationId: row.operationId,
    report: row.report as DiagnosisReport,
    disclaimer: view.disclaimer,
    provider: request.provider,
    modelId: request.modelId,
    createdAt: row.createdAt.toISOString(),
  };
}

/** `POST /v1/orgs/{orgId}/operations/{operationId}/diagnoses`. Authentication and `ai.use` run first (route). */
export function createDiagnosis(
  provider: ModelProvider | null,
  budget: AiBudgetService,
  diagnostics: DiagnosticsService,
  authz: Authorizer,
) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const id = orgId(req);
    const operationId = pathUuid(req.params['operationId'], 'operationId');
    await assertAiEnabled(provider, budget, id);
    const view = await authz.guard(req, 'ai.use', async () =>
      diagnostics.create(id, await authz.subject(req), operationId),
    );
    respond(res, 201, toAiDiagnosisDto(view));
  };
}

/** `GET /v1/orgs/{orgId}/operations/{operationId}/diagnoses`. Permission `operations.read`; AI_DISABLED comes after it. */
export function listDiagnoses(
  provider: ModelProvider | null,
  budget: AiBudgetService,
  diagnostics: DiagnosticsService,
  authz: Authorizer,
) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const id = orgId(req);
    const operationId = pathUuid(req.params['operationId'], 'operationId');
    await assertAiEnabled(provider, budget, id);
    const views = await diagnostics.list(id, await authz.subject(req), operationId);
    respond(res, 200, views.map(toAiDiagnosisDto));
  };
}
