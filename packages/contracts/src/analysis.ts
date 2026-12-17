import { z } from 'zod';

/**
 * Repository analysis result schemas.
 *
 * Declared here (not in `@cloudforge/repo-intel`) because API DTOs, the web graph and application
 * ports all need them. The functions that produce results live in `@cloudforge/repo-intel`.
 *
 * @see docs/specs/REPO_INTELLIGENCE.md#6-analysis-result
 */

export const ConfidenceSchema = z.enum(['high', 'medium', 'low']);
export type Confidence = z.infer<typeof ConfidenceSchema>;

/**
 * The only keys `DetectedComponent.fieldConfidence` may contain. A key is present exactly when the
 * component has a detected value for that field:
 *
 * - `type`: container-service or postgres
 * - `build`: build context and Dockerfile
 * - `image`: image reference
 * - `port`: listening port
 * - `expose`: public or internal
 * - `healthCheck`: health check path
 * - `env`: environment entries (lowest confidence over all entries)
 * - `postgres`: database and user
 */
export const FIELD_CONFIDENCE_KEYS = [
  'type',
  'build',
  'image',
  'port',
  'expose',
  'healthCheck',
  'env',
  'postgres',
] as const;
export type FieldConfidenceKey = (typeof FIELD_CONFIDENCE_KEYS)[number];

/**
 * `DetectedComponent.confidence` is the lowest confidence among these fields (those present). The
 * health check, env and postgres details do not lower it, because they are defaults or optional extras.
 */
export const COMPONENT_CONFIDENCE_FIELDS = ['type', 'build', 'image', 'port', 'expose'] as const;

export const EvidenceSchema = z.strictObject({
  id: z.string().regex(/^E[1-9]\d*$/),
  file: z.string().min(1),
  pointer: z.string().nullable(),
  line: z.number().int().min(1).nullable(),
  note: z.string(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

/** A finding. `meta` is an addition to the REPO_INTELLIGENCE section 6 shape (cycle path, ignored key). */
export const FindingSchema = z.strictObject({
  code: z.string().min(1),
  severity: z.enum(['info', 'warning', 'error']),
  message: z.string(),
  file: z.string().exactOptional(),
  pointer: z.string().exactOptional(),
  meta: z.record(z.string(), z.union([z.string(), z.array(z.string())])).exactOptional(),
});
export type Finding = z.infer<typeof FindingSchema>;

const EvidenceIdsSchema = z.array(z.string().regex(/^E[1-9]\d*$/));

const EnvEntrySchema = z
  .strictObject({
    name: z.string().min(1),
    kind: z.enum(['literal', 'reference', 'requires_input']),
    value: z.string().nullable(),
    reference: z.strictObject({ component: z.string().min(1), output: z.string().min(1) }).nullable(),
  })
  .superRefine((e, ctx) => {
    const ok =
      e.kind === 'literal'
        ? e.value !== null && e.reference === null
        : e.kind === 'reference'
          ? e.value === null && e.reference !== null
          : e.value === null && e.reference === null;
    if (!ok) ctx.addIssue({ code: 'custom', message: `Inconsistent env entry for kind ${e.kind}.` });
  });

export const AnalysisComponentSchema = z.strictObject({
  name: z.string().min(1),
  type: z.enum(['container-service', 'postgres']),
  build: z.strictObject({ context: z.string(), dockerfile: z.string() }).nullable(),
  image: z.string().nullable(),
  port: z.number().int().min(1).max(65535).nullable(),
  expose: z.enum(['public', 'internal']),
  healthCheck: z.strictObject({ path: z.string() }).nullable(),
  env: z.array(EnvEntrySchema),
  postgres: z.strictObject({ database: z.string(), user: z.string() }).nullable(),
  confidence: ConfidenceSchema,
  fieldConfidence: z.partialRecord(z.enum(FIELD_CONFIDENCE_KEYS), ConfidenceSchema),
  evidence: EvidenceIdsSchema,
});
export type AnalysisComponent = z.infer<typeof AnalysisComponentSchema>;

export const AnalysisEdgeSchema = z.strictObject({
  from: z.string().min(1),
  to: z.string().min(1),
  kind: z.enum(['dependsOn', 'reference']),
  provenance: z.enum(['manifest', 'compose.depends_on', 'inferred.env_host', 'override']),
  confidence: ConfidenceSchema,
  evidence: EvidenceIdsSchema,
});
export type AnalysisEdge = z.infer<typeof AnalysisEdgeSchema>;

export const AnalysisResultSchema = z.strictObject({
  analyzerVersion: z.string().min(1),
  layout: z.enum(['manifest', 'compose', 'node-single', 'none']),
  status: z.enum(['succeeded', 'unsupported']),
  rootPath: z.string(),
  commitSha: z.string(),
  treeDigest: z.string(),
  components: z.array(AnalysisComponentSchema),
  edges: z.array(AnalysisEdgeSchema),
  evidence: z.array(EvidenceSchema),
  findings: z.array(FindingSchema),
  suggestions: z.array(
    z.strictObject({
      code: z.string().min(1),
      message: z.string(),
      component: z.string().exactOptional(),
    }),
  ),
  stats: z.strictObject({
    filesScanned: z.number().int().min(0),
    bytesScanned: z.number().int().min(0),
  }),
});
export type AnalysisResult = z.infer<typeof AnalysisResultSchema>;
