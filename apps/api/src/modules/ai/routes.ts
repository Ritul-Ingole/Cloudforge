import type { AiBudgetService, ArchitectService, DiagnosticsService } from '@cloudforge/application';
import { CreateArchitectProposalRequestSchema } from '@cloudforge/contracts';
import type { ModelProvider } from '@cloudforge/ai';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { createArchitectProposal, getArchitectProposal } from './architect.js';
import { createDiagnosis, listDiagnoses } from './diagnoses.js';
import { getAiUsage } from './usage.js';

/** @see docs/specs/API.md#11-ai */
export function aiRoutes(
  provider: ModelProvider | null,
  budget: AiBudgetService,
  architect: ArchitectService,
  diagnostics: DiagnosticsService,
  authz: Authorizer,
): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/ai/usage',
      permission: 'ai.use',
      handler: getAiUsage(provider, budget),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/ai/architect-proposals',
      permission: 'ai.use',
      idempotent: true,
      body: CreateArchitectProposalRequestSchema,
      handler: createArchitectProposal(provider, budget, architect, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/ai/architect-proposals/:proposalId',
      permission: 'projects.read',
      handler: getArchitectProposal(provider, budget, architect, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/operations/:operationId/diagnoses',
      permission: 'ai.use',
      idempotent: true,
      handler: createDiagnosis(provider, budget, diagnostics, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/operations/:operationId/diagnoses',
      permission: 'operations.read',
      handler: listDiagnoses(provider, budget, diagnostics, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
