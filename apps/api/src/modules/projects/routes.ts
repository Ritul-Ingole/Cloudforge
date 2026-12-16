import type { ProjectService } from '@cloudforge/application';
import {
  CreateProjectRequestSchema,
  ListProjectsQuerySchema,
  UpdateProjectRequestSchema,
} from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { archiveProject, createProject, getProject, listProjects, updateProject } from './handlers.js';

/** @see docs/specs/API.md#7-repositories-projects-analyses-and-specs */
export function projectRoutes(projects: ProjectService, authz: Authorizer): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/projects',
      permission: 'projects.write',
      idempotent: true,
      body: CreateProjectRequestSchema,
      handler: createProject(projects, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/projects',
      permission: 'projects.read',
      query: ListProjectsQuerySchema,
      handler: listProjects(projects, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/projects/:projectId',
      permission: 'projects.read',
      handler: getProject(projects, authz),
    }),
    route({
      method: 'patch',
      path: '/v1/orgs/:orgId/projects/:projectId',
      permission: 'projects.write',
      body: UpdateProjectRequestSchema,
      handler: updateProject(projects, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/projects/:projectId/archive',
      permission: 'projects.write',
      handler: archiveProject(projects, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
