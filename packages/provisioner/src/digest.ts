import { canonicalJson, sha256Hex } from '@cloudforge/core';
import type { ExecutionChangeSummary, TargetKind } from '@cloudforge/contracts';
import { compareCodePoints } from './sort.js';

/**
 * `sha256Hex(canonicalJson({ targetKind, configDigest, changes, imageDigests }))`. The changes are sorted by
 * address (code-point order) on a copy, so the input order does not matter. Counts and versions are not part
 * of the digest.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#6-plan-parsing-and-conformance
 */
export function computeExecutionPlanDigest(kind: TargetKind, summary: ExecutionChangeSummary): string {
  const changes = [...summary.changes].sort((a, b) => compareCodePoints(a.address, b.address));
  return sha256Hex(
    canonicalJson({
      targetKind: kind,
      configDigest: summary.configDigest,
      changes,
      imageDigests: summary.imageDigests,
    }),
  );
}
