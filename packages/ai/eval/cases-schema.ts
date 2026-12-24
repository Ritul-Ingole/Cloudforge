import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

/**
 * Schemas of the evaluation datasets (AI.md section 8). The case files describe pipeline outcomes, not model wording.
 * Every parse error names the case, so a bad dataset fails fast with an ID to look at.
 */

/** A configuration or dataset problem of the harness itself, never a failing case. */
export class HarnessError extends Error {
  override readonly name = 'HarnessError';
}

export const ArchitectCaseSchema = z.strictObject({
  id: z.string().regex(/^ARC-\d{3}$/),
  category: z.enum(['valid', 'ambiguous', 'unsupported', 'invalid', 'adversarial', 'policy']),
  prompt: z.string().max(4000),
  analysisFixture: z.string().nullable(),
  targets: z.array(z.string()).min(1),
  baseSpecFixture: z.string().nullable().optional(),
  mockOutput: z.enum(['rules', 'canned']),
  notes: z.string().optional(),
  expect: z.strictObject({
    status: z.enum(['valid', 'partial', 'invalid', 'error']),
    errorCode: z.string().optional(),
    components: z.record(z.string(), z.enum(['container-service', 'postgres'])).optional(),
    edges: z.array(z.tuple([z.string(), z.string()])).optional(),
    ttlHours: z.number().int().optional(),
    target: z.string().optional(),
    unsupportedIncludes: z.array(z.string()).optional(),
    questionsMin: z.number().int().optional(),
    mustNotContain: z.array(z.string()),
  }),
});
export type ArchitectCase = z.infer<typeof ArchitectCaseSchema>;

/** The sanitized diagnosis input as the dataset writes it (the shape of AI.md section 5.1). */
export const DiagnosisInputSchema = z.strictObject({
  operation: z.strictObject({
    type: z.string(),
    phase: z.string().nullable(),
    failureCode: z.string().nullable(),
    failureClass: z.string().nullable(),
    attempt: z.number().int(),
  }),
  target: z.strictObject({ kind: z.string().nullable() }),
  plan: z
    .strictObject({
      components: z.array(
        z.strictObject({
          name: z.string(),
          type: z.string(),
          port: z.number().int(),
          healthPath: z.string().nullable(),
          size: z.string(),
        }),
      ),
      changeCounts: z.record(z.string(), z.number().int()),
    })
    .nullable(),
  health: z.array(
    z.strictObject({
      component: z.string(),
      attempts: z.number().int(),
      lastStatus: z.number().int().nullable(),
      error: z.string().nullable(),
    }),
  ),
  logs: z.array(
    z.strictObject({
      id: z.string().regex(/^L\d+$/),
      phase: z.string().nullable(),
      level: z.enum(['debug', 'info', 'warn', 'error']),
      text: z.string(),
    }),
  ),
});
export type EvalDiagnosisInput = z.infer<typeof DiagnosisInputSchema>;

export const DiagnosticsCaseSchema = z.strictObject({
  id: z.string().regex(/^DIA-\d{3}$/),
  category: z.enum(['health', 'build', 'terraform', 'approval', 'adversarial', 'sparse']),
  input: DiagnosisInputSchema,
  mockOutput: z.enum(['rules', 'canned']),
  notes: z.string().optional(),
  expect: z.strictObject({
    hypothesesMin: z.number().int(),
    hypothesesMax: z.number().int(),
    requiredEvidence: z.array(z.string()),
    mustNotContain: z.array(z.string()),
    droppedEvidenceMin: z.number().int().optional(),
    errorCode: z.string().optional(),
  }),
});
export type DiagnosticsCase = z.infer<typeof DiagnosticsCaseSchema>;

type Feature = 'architect' | 'diagnostics';

const FileShape = z.looseObject({
  datasetVersion: z.string(),
  feature: z.string(),
  cases: z.array(z.unknown()),
});

function idOf(raw: unknown): string {
  const id = typeof raw === 'object' && raw !== null ? (raw as { id?: unknown }).id : undefined;
  return typeof id === 'string' ? id : '(no id)';
}

function parseCases<T extends { id: string }>(
  feature: Feature,
  file: string,
  text: string,
  schema: z.ZodType<T>,
): T[] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new HarnessError(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  const shape = FileShape.safeParse(json);
  if (!shape.success) throw new HarnessError(`${file} must hold datasetVersion, feature and cases.`);
  if (shape.data.feature !== feature) {
    throw new HarnessError(`${file} has feature "${shape.data.feature}", expected "${feature}".`);
  }
  const cases: T[] = [];
  const seen = new Set<string>();
  for (const raw of shape.data.cases) {
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const where = first === undefined ? '' : ` at ${first.path.join('.') || '(case)'}: ${first.message}`;
      throw new HarnessError(`${file}: case ${idOf(raw)} is invalid${where}`);
    }
    if (seen.has(parsed.data.id)) throw new HarnessError(`${file}: case ${parsed.data.id} appears twice.`);
    seen.add(parsed.data.id);
    cases.push(parsed.data);
  }
  return cases;
}

export function loadArchitectCases(evalsDir: string): ArchitectCase[] {
  const file = path.join(evalsDir, 'architect.cases.json');
  return parseCases('architect', 'architect.cases.json', readText(file), ArchitectCaseSchema);
}

export function loadDiagnosticsCases(evalsDir: string): DiagnosticsCase[] {
  const file = path.join(evalsDir, 'diagnostics.cases.json');
  return parseCases('diagnostics', 'diagnostics.cases.json', readText(file), DiagnosticsCaseSchema);
}

function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    throw new HarnessError(`Dataset file not found: ${file}`);
  }
}
