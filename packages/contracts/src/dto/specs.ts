import { z } from 'zod';
import { DnsLabelSchema, IsoDateTimeSchema, IssueSchema, PrincipalRefSchema, UuidSchema } from '../common.js';
import { PageQuerySchema } from '../pagination.js';

/** @see docs/specs/API.md#7-repositories-projects-analyses-and-specs */
export const SpecDtoSchema = z.strictObject({
  id: UuidSchema,
  projectId: UuidSchema,
  name: z.string(),
  latestRevision: z.number().int().min(0),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
  archivedAt: IsoDateTimeSchema.nullable(),
});
export type SpecDto = z.infer<typeof SpecDtoSchema>;

export const SpecRevisionDtoSchema = z.strictObject({
  id: UuidSchema,
  specId: UuidSchema,
  revision: z.number().int().min(1),
  source: z.enum(['manual', 'analysis', 'ai_proposal']),
  contentYaml: z.string(),
  specDigest: z.string(),
  warnings: z.array(IssueSchema),
  createdBy: PrincipalRefSchema,
  createdAt: IsoDateTimeSchema,
});
export type SpecRevisionDto = z.infer<typeof SpecRevisionDtoSchema>;

/**
 * `contentYaml` has no length limit here: the service answers `413` above 64 KiB, which a schema
 * error (`400`) could not express.
 */
export const CreateSpecRequestSchema = z.union([
  z.strictObject({ name: DnsLabelSchema, contentYaml: z.string().min(1) }),
  z.strictObject({ name: DnsLabelSchema, fromAnalysisId: UuidSchema }),
  z.strictObject({ name: DnsLabelSchema, aiProposalId: UuidSchema }),
]);
export type CreateSpecRequest = z.infer<typeof CreateSpecRequestSchema>;

export const CreateSpecResponseSchema = z.strictObject({
  spec: SpecDtoSchema,
  revision: SpecRevisionDtoSchema,
});
export type CreateSpecResponse = z.infer<typeof CreateSpecResponseSchema>;

export const CreateSpecRevisionRequestSchema = z.strictObject({
  baseRevision: z.number().int().min(0),
  contentYaml: z.string().min(1),
  aiProposalId: UuidSchema.optional(),
});
export type CreateSpecRevisionRequest = z.infer<typeof CreateSpecRevisionRequestSchema>;

export const ValidateSpecRequestSchema = z.strictObject({
  contentYaml: z.string().min(1),
  projectId: UuidSchema.optional(),
});
export type ValidateSpecRequest = z.infer<typeof ValidateSpecRequestSchema>;

/** `normalized` is the `NormalizedSpec` of the spec package; contracts keep it loose on purpose. */
export const SpecValidationResultDtoSchema = z.strictObject({
  valid: z.boolean(),
  issues: z.array(IssueSchema),
  specDigest: z.string().nullable(),
  normalized: z.record(z.string(), z.unknown()).nullable(),
});
export type SpecValidationResultDto = z.infer<typeof SpecValidationResultDtoSchema>;

export const ListSpecsQuerySchema = PageQuerySchema.extend({
  cursor: z.string().min(1).max(512).optional(),
  includeArchived: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});
export type ListSpecsQuery = z.infer<typeof ListSpecsQuerySchema>;

export const ListSpecRevisionsQuerySchema = PageQuerySchema.extend({
  cursor: z.string().min(1).max(512).optional(),
  sort: z.literal('-revision').optional(),
});
export type ListSpecRevisionsQuery = z.infer<typeof ListSpecRevisionsQuerySchema>;
