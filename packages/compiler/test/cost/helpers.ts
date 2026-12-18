import type { PricingCatalog, TargetKind } from '@cloudforge/contracts';
import type { NormalizedSpec } from '@cloudforge/spec';
import { PLANNING_PROFILES } from '../../src/profiles.js';
import { estimateCost } from '../../src/cost/estimate.js';
import { pricingFor } from '../../src/cost/pricing.js';
import { buildCandidateShell } from '../../src/stages/candidates.js';
import { compileInput, expandIr } from '../stages/inputs.js';

/** Runs stages 3, 5 and 6 for one profile and estimates the cost with the given (or the committed) catalog. */
export function estimateFor(
  spec: NormalizedSpec,
  kind: TargetKind,
  profileId: 'minimal-cost' | 'balanced',
  pricing: PricingCatalog | null | 'committed' = 'committed',
) {
  const input = compileInput(spec, kind);
  const ir = expandIr(input, profileId);
  const profile = PLANNING_PROFILES.find((p) => p.id === profileId);
  if (profile === undefined) throw new Error('unknown profile');
  const shell = buildCandidateShell(profile, spec, kind);
  if ('issues' in shell) throw new Error('no task size fits');
  const catalog = pricing === 'committed' ? pricingFor(kind, kind === 'aws' ? spec.region : null) : pricing;
  return estimateCost({
    targetKind: kind,
    candidate: { ...shell, ir },
    spec,
    pricing: catalog,
    ttlHours: spec.ttlHours,
  });
}
