import type { SpecService } from '@cloudforge/application';
import {
  CreateSpecRequestSchema,
  CreateSpecRevisionRequestSchema,
  ListSpecRevisionsQuerySchema,
  ListSpecsQuerySchema,
  ValidateSpecRequestSchema,
} from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import {
  archiveSpec,
  createSpec,
  createSpecRevision,
  getSpec,
  getSpecRevision,
  listSpecRevisions,
  listSpecs,
  validateSpec,
} from './handlers.js';

/** @see docs/specs/API.md#7-repositories-projects-analyses-and-specs */
export function specRoutes(specs: SpecService, authz: Authorizer): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/projects/:projectId/specs',
      permission: 'specs.write',
      idempotent: true,
      body: CreateSpecRequestSchema,
      handler: createSpec(specs, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/projects/:projectId/specs',
      permission: 'specs.read',
      query: ListSpecsQuerySchema,
      handler: listSpecs(specs, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/specs/:specId',
      permission: 'specs.read',
      handler: getSpec(specs, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/specs/:specId/revisions',
      permission: 'specs.read',
      query: ListSpecRevisionsQuerySchema,
      handler: listSpecRevisions(specs, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/specs/:specId/revisions/:revision',
      permission: 'specs.read',
      handler: getSpecRevision(specs, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/specs/:specId/revisions',
      permission: 'specs.write',
      idempotent: true,
      body: CreateSpecRevisionRequestSchema,
      handler: createSpecRevision(specs, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/specs/:specId/archive',
      permission: 'specs.write',
      handler: archiveSpec(specs, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/spec-validations',
      permission: 'specs.read',
      body: ValidateSpecRequestSchema,
      handler: validateSpec(specs, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
