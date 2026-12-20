import type { ExecutionChangeSummary } from '@cloudforge/contracts';
import { compareCodePoints } from '../sort.js';
import type { ImageRef } from '../types.js';
import type { ParsedPlan } from './plan-json.js';

/**
 * Builds the execution summary: changes sorted by address (code-point order), counts for managed changes
 * (`read` is not counted), and the image digests by component.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#6-plan-parsing-and-conformance
 */
export function summarizePlan(
  parsed: ParsedPlan,
  configDigest: string,
  images: ImageRef[],
): ExecutionChangeSummary {
  const changes = [...parsed.changes].sort((a, b) => compareCodePoints(a.address, b.address));
  const counts = { create: 0, update: 0, replace: 0, delete: 0, noop: 0 };
  for (const change of changes) {
    switch (change.actions) {
      case 'create':
        counts.create += 1;
        break;
      case 'update':
        counts.update += 1;
        break;
      case 'replace':
        counts.replace += 1;
        break;
      case 'delete':
        counts.delete += 1;
        break;
      case 'no-op':
        counts.noop += 1;
        break;
      default:
        break;
    }
  }
  const imageDigests: Record<string, string> = {};
  for (const image of images) imageDigests[image.component] = image.digest;
  return {
    terraformVersion: parsed.terraformVersion,
    providerVersions: { ...parsed.providerVersions },
    configDigest,
    counts,
    changes,
    imageDigests,
  };
}
