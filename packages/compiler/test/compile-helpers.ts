import type { TargetKind } from '@cloudforge/contracts';
import type { NormalizedSpec } from '@cloudforge/spec';
import { compile } from '../src/compile.js';
import { pricingFor } from '../src/cost/pricing.js';
import type { CompileInput } from '../src/types.js';
import { fixtureSpec } from './stages/helpers.js';
import { compileInput } from './stages/inputs.js';

export const FIXTURE_KINDS: Record<string, TargetKind> = {
  'notes-local.yaml': 'local_docker',
  'secret-literal.yaml': 'local_docker',
  'notes-sim.yaml': 'simulated',
  'notes-aws.yaml': 'aws',
  'notes-aws-too-cheap.yaml': 'aws',
};

/** A compile input for a spec, with the committed pricing catalog of its target. */
export function inputFor(
  spec: NormalizedSpec,
  kind: TargetKind,
  over: Partial<CompileInput> = {},
): CompileInput {
  return compileInput(spec, kind, { pricing: pricingFor(kind, spec.region), ...over });
}

export function fixtureInput(fixture: string, over: Partial<CompileInput> = {}): CompileInput {
  const kind = FIXTURE_KINDS[fixture];
  if (kind === undefined) throw new Error(`no kind for ${fixture}`);
  return inputFor(fixtureSpec(fixture), kind, over);
}

/** Compiles and requires `ok: true`. */
export function compileOk(input: CompileInput) {
  const result = compile(input);
  if (!result.ok) throw new Error(`compile failed: ${JSON.stringify(result.issues)}`);
  return result;
}

export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
