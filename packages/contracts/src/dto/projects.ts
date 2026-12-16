import { z } from 'zod';
import { ANALYSIS_STATUSES } from '../enums.js';
import { IsoDateTimeSchema, UuidSchema } from '../common.js';
import { PageQuerySchema } from '../pagination.js';

export const ProjectDtoSchema = z.strictObject({
  id: UuidSchema,
  repositoryId: UuidSchema,
  name: z.string(),
  slug: z.string(),
  rootPath: z.string(),
  createdAt: IsoDateTimeSchema,
  archivedAt: IsoDateTimeSchema.nullable(),
  latestAnalysis: z
    .strictObject({
      id: UuidSchema,
      status: z.enum(ANALYSIS_STATUSES),
      completedAt: IsoDateTimeSchema.nullable(),
    })
    .nullable(),
});
export type ProjectDto = z.infer<typeof ProjectDtoSchema>;

const ProjectNameSchema = z.string().trim().min(1).max(60);

/** `slug` and `rootPath` are checked and normalized by the service (the slug may come from the name). */
export const CreateProjectRequestSchema = z.strictObject({
  repositoryId: UuidSchema,
  name: ProjectNameSchema,
  slug: z.string().max(64).optional(),
  rootPath: z.string().max(255).optional(),
});
export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;

export const UpdateProjectRequestSchema = z.strictObject({ name: ProjectNameSchema });
export type UpdateProjectRequest = z.infer<typeof UpdateProjectRequestSchema>;

export const ListProjectsQuerySchema = PageQuerySchema.extend({
  cursor: z.string().min(1).max(512).optional(),
  repositoryId: UuidSchema.optional(),
  includeArchived: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  sort: z.enum(['name', '-createdAt']).default('name'),
});
export type ListProjectsQuery = z.infer<typeof ListProjectsQuerySchema>;
