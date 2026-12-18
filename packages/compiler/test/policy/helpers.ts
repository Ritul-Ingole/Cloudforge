import { readFileSync } from 'node:fs';
import path from 'node:path';
import { TargetConfigSchema, DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import type { PricingCatalog, TargetKind } from '@cloudforge/contracts';
import { normalizeSpec, parseSpecYaml } from '@cloudforge/spec';
import type { NormalizedComponent, NormalizedSpec } from '@cloudforge/spec';
import { PLANNING_PROFILES } from '../../src/profiles.js';
import { evaluateSpecPolicies } from '../../src/policy/registry.js';
import type { SpecPolicyInput } from '../../src/policy/types.js';
import { buildCandidateShell } from '../../src/stages/candidates.js';
import { estimateFor } from '../cost/helpers.js';
import { awsConfig } from '../stages/inputs.js';

const repoRoot = path.resolve(import.meta.dirname, '../../../..');

export const FIXTURE_KIND: Record<string, TargetKind> = {
  'notes-aws.yaml': 'aws',
  'notes-aws-too-cheap.yaml': 'aws',
  'notes-local.yaml': 'local_docker',
  'secret-literal.yaml': 'local_docker',
  'notes-sim.yaml': 'simulated',
};

export function targetFor(kind: TargetKind): SpecPolicyInput['target'] {
  return { kind, config: kind === 'aws' ? awsConfig() : TargetConfigSchema.parse({ kind }) };
}

/**
 * A policy input from a fixture. The spec, its warnings and the cost come from the real parser,
 * normalizer and estimator. `over` replaces whole fields.
 */
export function policyInput(
  fixture: string,
  options: {
    profile?: 'minimal-cost' | 'balanced';
    pricing?: PricingCatalog | null | 'committed';
    over?: Partial<SpecPolicyInput>;
  } = {},
): SpecPolicyInput {
  const kind = FIXTURE_KIND[fixture];
  if (kind === undefined) throw new Error(`no target kind for ${fixture}`);
  const parsed = parseSpecYaml(readFileSync(path.join(repoRoot, 'fixtures', 'specs', fixture), 'utf8'));
  if (!parsed.ok) throw new Error(`fixture ${fixture} is invalid`);
  const spec = normalizeSpec(parsed.spec);
  const profileId = options.profile ?? 'minimal-cost';
  const profile = PLANNING_PROFILES.find((p) => p.id === profileId);
  if (profile === undefined) throw new Error('unknown profile');
  const shell = buildCandidateShell(profile, spec, kind);
  if ('issues' in shell) throw new Error('no task size fits');
  return {
    spec,
    specWarnings: parsed.warnings,
    candidate: shell,
    cost: estimateFor(spec, kind, profileId, options.pricing === undefined ? 'committed' : options.pricing),
    orgPolicy: DEFAULT_ORG_POLICY,
    target: targetFor(kind),
    repositoryTrustedForBuild: true,
    ...options.over,
  };
}

/** A copy of the spec with one component changed. */
export function patchComponent(
  spec: NormalizedSpec,
  name: string,
  patch: Partial<NormalizedComponent>,
): NormalizedSpec {
  return { ...spec, components: spec.components.map((c) => (c.name === name ? { ...c, ...patch } : c)) };
}

export const indexOf = (spec: NormalizedSpec, name: string): number =>
  spec.components.findIndex((c) => c.name === name);

/** The result of one rule. */
export function resultOf(input: SpecPolicyInput, ruleId: string) {
  const result = evaluateSpecPolicies(input).find((r) => r.ruleId === ruleId);
  if (result === undefined) throw new Error(`no result for ${ruleId}`);
  return result;
}

/**
 * Rule IDs with the given prefix (`P-`, later `X-`) from the first-column code spans of the tables in
 * POLICY_AND_COST sections 3 and 6, in document order. Throws when the file is missing.
 */
export function documentedRuleIds(prefix: string): string[] {
  const text = readFileSync(POLICY_DOC, 'utf8');
  const ids: string[] = [];
  let inTableSection = false;
  for (const line of text.split('\n')) {
    const heading = /^## (\d+)\./.exec(line);
    if (heading !== null) inTableSection = heading[1] === '3' || heading[1] === '6';
    if (!inTableSection || !line.startsWith('|')) continue;
    const firstCell = line.split('|')[1]?.trim() ?? '';
    const code = /^`([^`]+)`$/.exec(firstCell)?.[1];
    if (code?.startsWith(prefix) === true) ids.push(code);
  }
  return ids;
}

export const PACK_DIR = path.resolve(import.meta.dirname, '../../../../Instructions');
export const POLICY_DOC = path.resolve(
  import.meta.dirname,
  '../../../../Instructions/docs/specs/POLICY_AND_COST.md',
);
