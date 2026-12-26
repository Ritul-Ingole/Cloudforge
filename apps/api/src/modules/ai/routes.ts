import type { AiBudgetService, ArchitectService, DiagnosticsService } from '@cloudforge/application';
import {
  AiDiagnosisDtoSchema,
  AiProposalDtoSchema,
  AiUsageDtoSchema,
  CreateArchitectProposalRequestSchema,
} from '@cloudforge/contracts';
import type { ModelProvider } from '@cloudforge/ai';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { createArchitectProposal, getArchitectProposal } from './architect.js';
import { createDiagnosis, listDiagnoses } from './diagnoses.js';
import { getAiUsage } from './usage.js';
import { z } from 'zod';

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
      auth: 'session',
      operationId: 'getAiUsage',
      summary: 'Get ai usage',
      responses: { 200: AiUsageDtoSchema },
      permission: 'ai.use',
      handler: getAiUsage(provider, budget),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/ai/architect-proposals',
      auth: 'session',
      operationId: 'createArchitectProposal',
      summary: 'Create architect proposal',
      responses: { 201: AiProposalDtoSchema },
      errors: [403, 413, 429, 502, 503],
      permission: 'ai.use',
      idempotent: true,
      body: CreateArchitectProposalRequestSchema,
      handler: createArchitectProposal(provider, budget, architect, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/ai/architect-proposals/:proposalId',
      auth: 'session',
      operationId: 'getArchitectProposal',
      summary: 'Get architect proposal',
      responses: { 200: AiProposalDtoSchema },
      permission: 'projects.read',
      handler: getArchitectProposal(provider, budget, architect, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/operations/:operationId/diagnoses',
      auth: 'session',
      operationId: 'createDiagnosis',
      summary: 'Create diagnosis',
      responses: { 201: AiDiagnosisDtoSchema },
      errors: [409],
      permission: 'ai.use',
      idempotent: true,
      handler: createDiagnosis(provider, budget, diagnostics, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/operations/:operationId/diagnoses',
      auth: 'session',
      operationId: 'listDiagnoses',
      summary: 'List diagnoses',
      responses: { 200: z.array(AiDiagnosisDtoSchema) },
      permission: 'operations.read',
      handler: listDiagnoses(provider, budget, diagnostics, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
