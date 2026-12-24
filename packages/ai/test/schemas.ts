import { z } from 'zod';

/**
 * Test-local copies of the output schemas in AI.md sections 4.4 and 5.3. CF-069 and CF-072 own the real schemas
 * (`packages/ai/src/{architect,diagnostics}/schema.ts`) and replace these copies.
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

const evidenceId = z.string().regex(/^(L\d+|F:[a-zA-Z.]+)$/);

export const DiagnosisReportSchema = z.strictObject({
  summary: z.string().max(500),
  knownFacts: z
    .array(z.strictObject({ text: z.string().max(300), evidence: z.array(evidenceId).min(1).max(5) }))
    .max(10),
  hypotheses: z
    .array(
      z.strictObject({
        title: z.string().max(120),
        explanation: z.string().max(600),
        likelihood: z.enum(['high', 'medium', 'low']),
        evidence: z.array(evidenceId).min(1).max(8),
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
