import { sha256Hex } from '@cloudforge/core';

/**
 * The key of one image build: `sha256Hex(targetId|repositoryId|commitSha|component|buildConfigDigest)`. The
 * same inputs always give the same key, so an artifact with this key can be reused. The worker and the adapter
 * must call this with the same values.
 *
 * @see docs/specs/BUILD_MODEL.md#2-interface
 */
export function computeBuildKey(i: {
  targetId: string;
  repositoryId: string;
  commitSha: string;
  component: string;
  buildConfigDigest: string;
}): string {
  return sha256Hex([i.targetId, i.repositoryId, i.commitSha, i.component, i.buildConfigDigest].join('|'));
}
