import type { ProjectService } from '@cloudforge/application';
import {
  CreateProjectRequestSchema,
  ListProjectsQuerySchema,
  ProjectDtoSchema,
  UpdateProjectRequestSchema,
  pageSchema,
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
      operationId: 'createProject',
      summary: 'Create project',
      responses: { 201: ProjectDtoSchema },
      errors: [409],
      permission: 'projects.write',
      idempotent: true,
      body: CreateProjectRequestSchema,
      handler: createProject(projects, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/projects',
      operationId: 'listProjects',
      summary: 'List projects',
      responses: { 200: pageSchema(ProjectDtoSchema) },
      permission: 'projects.read',
      query: ListProjectsQuerySchema,
      handler: listProjects(projects, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/projects/:projectId',
      operationId: 'getProject',
      summary: 'Get project',
      responses: { 200: ProjectDtoSchema },
      permission: 'projects.read',
      handler: getProject(projects, authz),
    }),
    route({
      method: 'patch',
      path: '/v1/orgs/:orgId/projects/:projectId',
      auth: 'session',
      operationId: 'updateProject',
      summary: 'Update project',
      responses: { 200: ProjectDtoSchema },
      permission: 'projects.write',
      body: UpdateProjectRequestSchema,
      handler: updateProject(projects, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/projects/:projectId/archive',
      auth: 'session',
      operationId: 'archiveProject',
      summary: 'Archive project',
      responses: { 200: ProjectDtoSchema },
      errors: [409],
      permission: 'projects.write',
      handler: archiveProject(projects, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
