import { z } from 'zod';

import { ArchitectProposalSchema } from '@cloudforge/contracts';

/**
 * The Architect schema is the real one (`@cloudforge/contracts`, AI.md section 4.4). The diagnosis schema is still a
 * test-local copy of AI.md section 5.3 until CF-072 adds the real one.
 */
export { ArchitectProposalSchema };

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
