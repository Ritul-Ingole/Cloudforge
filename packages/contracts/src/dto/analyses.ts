import { z } from 'zod';
import { AnalysisResultSchema } from '../analysis.js';
import { ComponentOverridesDocSchema } from '../component-overrides.js';
import { IsoDateTimeSchema, UuidSchema } from '../common.js';
import { ANALYSIS_STATUSES } from '../enums.js';
import { PageQuerySchema } from '../pagination.js';
import { OperationDtoSchema } from './plans.js';

/** `result` is the effective result: the stored one with the project's overrides applied. */
export const AnalysisDtoSchema = z.strictObject({
  id: UuidSchema,
  projectId: UuidSchema,
  status: z.enum(ANALYSIS_STATUSES),
  commitSha: z.string(),
  refName: z.string().nullable(),
  analyzerVersion: z.string(),
  result: AnalysisResultSchema.nullable(),
  errorCode: z.string().nullable(),
  operationId: UuidSchema.nullable(),
  createdAt: IsoDateTimeSchema,
  completedAt: IsoDateTimeSchema.nullable(),
});
export type AnalysisDto = z.infer<typeof AnalysisDtoSchema>;

/** `ref` defaults to the default branch of the repository. */
export const CreateAnalysisRequestSchema = z.strictObject({
  ref: z
    .strictObject({
      type: z.enum(['branch', 'pull_request', 'commit']),
      name: z.string().min(1).max(255),
    })
    .optional(),
});
export type CreateAnalysisRequest = z.infer<typeof CreateAnalysisRequestSchema>;

export const CreateAnalysisResponseSchema = z.strictObject({
  analysis: AnalysisDtoSchema,
  operation: OperationDtoSchema,
});
export type CreateAnalysisResponse = z.infer<typeof CreateAnalysisResponseSchema>;

export const ListAnalysesQuerySchema = PageQuerySchema.extend({
  cursor: z.string().min(1).max(512).optional(),
  sort: z.literal('-createdAt').optional(),
});
export type ListAnalysesQuery = z.infer<typeof ListAnalysesQuerySchema>;

/** `version` is 0 and `updatedAt` null while the project has no overrides. */
export const ComponentOverridesDtoSchema = z.strictObject({
  version: z.number().int().min(0),
  overrides: ComponentOverridesDocSchema,
  updatedAt: IsoDateTimeSchema.nullable(),
});
export type ComponentOverridesDto = z.infer<typeof ComponentOverridesDtoSchema>;

export const PutComponentOverridesRequestSchema = z.strictObject({ overrides: ComponentOverridesDocSchema });
export type PutComponentOverridesRequest = z.infer<typeof PutComponentOverridesRequestSchema>;
