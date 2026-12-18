import { AppError } from '@cloudforge/core';
import type { EvaluatedCandidate } from './evaluate.js';

/**
 * Stage 8 selection: the requested profile is selected whether or not it is feasible. The compiler never
 * substitutes another profile. The others are the alternatives, in the order given (registry order).
 *
 * @see docs/specs/COMPILER.md#8-stage-78-cost-policy-feasibility-scores-selection
 */
export function selectCandidate(
  evaluated: readonly EvaluatedCandidate[],
  requested: 'minimal-cost' | 'balanced',
): { selected: EvaluatedCandidate; alternatives: EvaluatedCandidate[] } {
  const selected = evaluated.find((e) => e.candidate.profile === requested);
  if (selected === undefined)
    throw new AppError('INTERNAL', `select: no candidate for profile "${requested}"`);
  return { selected, alternatives: evaluated.filter((e) => e !== selected) };
}
