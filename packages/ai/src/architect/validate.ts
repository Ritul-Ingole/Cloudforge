import { ArchitectProposalSchema } from '@cloudforge/contracts';
import type { ArchitectProposal, Issue } from '@cloudforge/contracts';
import { EnvironmentSpecV1Schema } from '@cloudforge/spec';
import type { EnvironmentSpecV1 } from '@cloudforge/spec';
import type { ZodError } from 'zod';

/**
 * The validation steps of AI.md section 4.4 that need no provider or compiler: step 1 (the output schema) and step 2
 * (the spec schema). Issue messages are fixed text written here, so no model or repository text reaches a message.
 */

const MAX_ISSUES = 20;

export type SpecCheck =
  { kind: 'missing' } | { kind: 'invalid'; issues: Issue[] } | { kind: 'valid'; spec: EnvironmentSpecV1 };

export type Evaluation =
  { ok: true; proposal: ArchitectProposal; spec: SpecCheck } | { ok: false; issues: Issue[] };

/** One CloudForge-written issue per schema error, at the path of the error. */
function issuesOf(err: ZodError, prefix: string, message: string, code: string): Issue[] {
  return err.issues.slice(0, MAX_ISSUES).map((i) => ({
    path: prefix + i.path.map((p) => `/${String(p)}`).join(''),
    code,
    message,
    severity: 'error' as const,
  }));
}

/** Step 2: `spec` against `EnvironmentSpecV1Schema`. A null spec is "missing", which does not trigger a repair. */
export function checkSpec(spec: unknown): SpecCheck {
  if (spec === null) return { kind: 'missing' };
  const parsed = EnvironmentSpecV1Schema.safeParse(spec);
  if (!parsed.success) {
    return {
      kind: 'invalid',
      issues: issuesOf(
        parsed.error,
        '/spec',
        'The spec does not match the EnvironmentSpec v1 schema.',
        'ai.spec_schema',
      ),
    };
  }
  return { kind: 'valid', spec: parsed.data };
}

/** Step 1: the whole output against `ArchitectProposalSchema`. On success the spec is also checked (step 2). */
export function evaluateOutput(output: unknown): Evaluation {
  const parsed = ArchitectProposalSchema.safeParse(output);
  if (!parsed.success) {
    return {
      ok: false,
      issues: issuesOf(
        parsed.error,
        '',
        'The output does not match the proposal schema.',
        'ai.output_schema',
      ),
    };
  }
  return { ok: true, proposal: parsed.data, spec: checkSpec(parsed.data.spec) };
}
