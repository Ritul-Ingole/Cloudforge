import type { AnalysisService, ComponentOverridesService } from '@cloudforge/application';
import {
  AnalysisDtoSchema,
  ComponentOverridesDtoSchema,
  CreateAnalysisRequestSchema,
  CreateAnalysisResponseSchema,
  ListAnalysesQuerySchema,
  PutComponentOverridesRequestSchema,
  pageSchema,
} from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import {
  createAnalysis,
  getAnalysis,
  getComponentOverrides,
  listAnalyses,
  putComponentOverrides,
} from './handlers.js';

/** @see docs/specs/API.md#7-repositories-projects-analyses-and-specs */
export function analysisRoutes(
  analyses: AnalysisService,
  overrides: ComponentOverridesService,
  authz: Authorizer,
): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/projects/:projectId/analyses',
      operationId: 'createAnalysis',
      summary: 'Create analysis',
      responses: { 202: CreateAnalysisResponseSchema },
      errors: [422, 502],
      permission: 'analyses.create',
      idempotent: true,
      body: CreateAnalysisRequestSchema,
      handler: createAnalysis(analyses, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/projects/:projectId/analyses',
      operationId: 'listAnalyses',
      summary: 'List analyses',
      responses: { 200: pageSchema(AnalysisDtoSchema) },
      permission: 'projects.read',
      query: ListAnalysesQuerySchema,
      handler: listAnalyses(analyses, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/analyses/:analysisId',
      operationId: 'getAnalysis',
      summary: 'Get analysis',
      responses: { 200: AnalysisDtoSchema },
      permission: 'projects.read',
      handler: getAnalysis(analyses, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/projects/:projectId/component-overrides',
      operationId: 'getComponentOverrides',
      summary: 'Get component overrides',
      responses: { 200: ComponentOverridesDtoSchema },
      permission: 'projects.read',
      handler: getComponentOverrides(overrides, authz),
    }),
    route({
      method: 'put',
      path: '/v1/orgs/:orgId/projects/:projectId/component-overrides',
      auth: 'session',
      operationId: 'putComponentOverrides',
      summary: 'Put component overrides',
      responses: { 200: ComponentOverridesDtoSchema },
      errors: [409],
      permission: 'projects.write',
      body: PutComponentOverridesRequestSchema,
      handler: putComponentOverrides(overrides, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
