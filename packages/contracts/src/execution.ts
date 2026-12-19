import { z } from 'zod';

/**
 * Normalized Terraform plan data shared by the provisioner, the compiler's execution policy rules and
 * the API DTOs.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#6-plan-parsing-and-conformance
 */

export const CHANGE_ACTIONS = ['create', 'update', 'delete', 'replace', 'no-op', 'read'] as const;

export const NormalizedChangeSchema = z.strictObject({
  /** Full address, with the index. */
  address: z.string().min(1),
  /** The address without the index; it matches the IR address. */
  baseAddress: z.string().min(1),
  type: z.string().min(1),
  actions: z.enum(CHANGE_ACTIONS),
  /** Docker labels or AWS `tags_all` from `after` (from `before` for a delete). */
  labels: z.record(z.string(), z.string()),
  /** Allowlisted, non-sensitive attributes only. */
  keyAttributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
});
export type NormalizedChange = z.infer<typeof NormalizedChangeSchema>;

export const ExecutionChangeSummarySchema = z.strictObject({
  terraformVersion: z.string().nullable(),
  providerVersions: z.record(z.string(), z.string()),
  configDigest: z.string().regex(/^[0-9a-f]{64}$/),
  counts: z.strictObject({
    create: z.number().int().min(0),
    update: z.number().int().min(0),
    replace: z.number().int().min(0),
    delete: z.number().int().min(0),
    noop: z.number().int().min(0),
  }),
  /** Sorted by address. */
  changes: z.array(NormalizedChangeSchema),
  imageDigests: z.record(z.string(), z.string()),
});
export type ExecutionChangeSummary = z.infer<typeof ExecutionChangeSummarySchema>;

export const ConformanceReportSchema = z.strictObject({
  conforming: z.boolean(),
  unexpected: z.array(z.strictObject({ address: z.string(), actions: z.string() })),
  missing: z.array(z.string()),
  incompatible: z.array(z.strictObject({ address: z.string(), expected: z.string(), actual: z.string() })),
});
export type ConformanceReport = z.infer<typeof ConformanceReportSchema>;
