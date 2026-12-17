import { canonicalJson, sha256Hex } from '@cloudforge/core';
import type { AnalysisResult } from '@cloudforge/contracts';

/**
 * SHA-256 (hex) of the canonical JSON of an analysis result.
 *
 * @see docs/specs/REPO_INTELLIGENCE.md#6-analysis-result
 */
export function resultDigest(result: AnalysisResult): string {
  return sha256Hex(canonicalJson(result));
}
