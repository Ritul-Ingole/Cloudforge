import { z } from 'zod';
import { DecimalStringSchema, IsoDateTimeSchema, IssueSchema, UuidSchema } from '../common.js';
import { PolicyResultSchema } from '../policy.js';

/**
 * `GET /ai/usage`. The counters use two windows:
 * - `requests` counts the requests of the current UTC hour, and `windowStart` is the start of that hour
 *   ("N of 20 requests this hour"). Requests rejected for budget are not counted.
 * - `inputTokens`, `outputTokens` and `estimatedCostUsd` are totals for the current UTC day.
 *
 * @see docs/specs/API.md#11-ai
 */
export const AiUsageDtoSchema = z.strictObject({
  windowStart: IsoDateTimeSchema,
  requests: z.number().int().min(0),
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  estimatedCostUsd: DecimalStringSchema,
  limits: z.strictObject({
    requestsPerHour: z.number().int().min(0),
    tokensPerDay: z.number().int().min(0),
  }),
});
export type AiUsageDto = z.infer<typeof AiUsageDtoSchema>;

/**
 * The Architect output (AI.md section 4.4). `spec` is an `EnvironmentSpecV1` document or null. It stays `unknown`
 * here because contracts do not depend on `@cloudforge/spec`; the pipeline validates it with that schema.
 *
 * @see docs/specs/AI.md#44-output-schema-and-validation
 */
export const ArchitectProposalSchema = z.strictObject({
  summary: z.string().min(1).max(500),
  spec: z.unknown().nullable(),
  assumptions: z
    .array(
      z.strictObject({
        text: z.string().max(300),
        evidence: z.array(z.string().regex(/^(E\d+|user)$/)).max(5),
      }),
    )
    .max(20),
  questions: z.array(z.string().max(300)).max(10),
  unsupportedRequests: z
    .array(z.strictObject({ request: z.string().max(200), reason: z.string().max(300) }))
    .max(10),
  confidence: z.enum(['high', 'medium', 'low']),
});
export type ArchitectProposal = z.infer<typeof ArchitectProposalSchema>;

/**
 * `POST /ai/architect-proposals`. The prompt is checked for a non-blank value here. Its length limit (4,000
 * characters) is checked by the service, so an over-long prompt gets `413 AI_INPUT_TOO_LARGE`, not a 400.
 *
 * @see docs/specs/API.md#11-ai
 */
export const CreateArchitectProposalRequestSchema = z.strictObject({
  projectId: UuidSchema,
  prompt: z.string().refine((s) => s.trim().length > 0, 'The prompt must not be blank.'),
  analysisId: UuidSchema.optional(),
  baseSpecRevisionId: UuidSchema.optional(),
});
export type CreateArchitectProposalRequest = z.infer<typeof CreateArchitectProposalRequestSchema>;

/** `AiProposalDto` of API.md section 11. */
export const AiProposalDtoSchema = z.strictObject({
  id: UuidSchema,
  projectId: UuidSchema,
  status: z.enum(['valid', 'partial', 'invalid']),
  proposal: ArchitectProposalSchema,
  specYaml: z.string().nullable(),
  validation: z.strictObject({
    issues: z.array(IssueSchema),
    compileIssues: z.array(IssueSchema),
    policy: z.array(PolicyResultSchema),
  }),
  provider: z.string(),
  modelId: z.string().nullable(),
  promptTemplateVersion: z.string(),
  createdAt: IsoDateTimeSchema,
  expiresAt: IsoDateTimeSchema,
});
export type AiProposalDto = z.infer<typeof AiProposalDtoSchema>;

const EvidenceIdSchema = z.string().regex(/^(L\d+|F:[a-zA-Z.]+)$/);

/**
 * The Diagnostics output (AI.md section 5.3). Evidence IDs are `L<seq>` for a log line of the input, or `F:<path>` for
 * a field of the input.
 *
 * @see docs/specs/AI.md#53-output
 */
export const DiagnosisReportSchema = z.strictObject({
  summary: z.string().max(500),
  knownFacts: z
    .array(z.strictObject({ text: z.string().max(300), evidence: z.array(EvidenceIdSchema).min(1).max(5) }))
    .max(10),
  hypotheses: z
    .array(
      z.strictObject({
        title: z.string().max(120),
        explanation: z.string().max(600),
        likelihood: z.enum(['high', 'medium', 'low']),
        evidence: z.array(EvidenceIdSchema).min(1).max(8),
        suggestedChecks: z.array(z.string().max(200)).max(5),
      }),
    )
    .max(5),
  suggestedActions: z
    .array(
      z.strictObject({
        kind: z.enum(['edit_spec', 'check_logs', 'create_new_plan', 'retry', 'contact_admin', 'other']),
        description: z.string().max(300),
      }),
    )
    .max(5),
});
export type DiagnosisReport = z.infer<typeof DiagnosisReportSchema>;

/** The text the API adds to every diagnosis (AI.md section 5.3). S-15 of SCREENS.md words it without "only". */
export const DIAGNOSIS_DISCLAIMER = 'Advisory only \u2014 not a verified diagnosis.';

/** `AiDiagnosisDto` of API.md section 11, plus the top-level `disclaimer`. */
export const AiDiagnosisDtoSchema = z.strictObject({
  id: UuidSchema,
  operationId: UuidSchema,
  report: DiagnosisReportSchema,
  disclaimer: z.string(),
  provider: z.string(),
  modelId: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
});
export type AiDiagnosisDto = z.infer<typeof AiDiagnosisDtoSchema>;
