import type { AnalysisService, ComponentOverridesService } from '@cloudforge/application';
import {
  CreateAnalysisRequestSchema,
  ListAnalysesQuerySchema,
  PutComponentOverridesRequestSchema,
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
      permission: 'analyses.create',
      idempotent: true,
      body: CreateAnalysisRequestSchema,
      handler: createAnalysis(analyses, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/projects/:projectId/analyses',
      permission: 'projects.read',
      query: ListAnalysesQuerySchema,
      handler: listAnalyses(analyses, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/analyses/:analysisId',
      permission: 'projects.read',
      handler: getAnalysis(analyses, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/projects/:projectId/component-overrides',
      permission: 'projects.read',
      handler: getComponentOverrides(overrides, authz),
    }),
    route({
      method: 'put',
      path: '/v1/orgs/:orgId/projects/:projectId/component-overrides',
      permission: 'projects.write',
      body: PutComponentOverridesRequestSchema,
      handler: putComponentOverrides(overrides, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
