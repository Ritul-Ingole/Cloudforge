import { AppError } from '@cloudforge/core';
import type { TargetKind } from '@cloudforge/contracts';
import { createSimulatedAdapter } from './simulated/adapter.js';
import type { ProvisionerAdapter, ProvisionerDeps } from './types.js';

const unavailable = (): Promise<never> =>
  Promise.reject(new AppError('TARGET_UNAVAILABLE', 'adapter not implemented yet'));

/**
 * An adapter that is not built yet. Every method rejects with `TARGET_UNAVAILABLE`; none can succeed
 * silently (`local_docker`: CF-065, `aws`: CF-084).
 */
function notImplemented(kind: TargetKind): ProvisionerAdapter {
  return {
    kind,
    checkAvailability: unavailable,
    prepare: unavailable,
    apply: unavailable,
    verifyHealth: unavailable,
    planDestroy: unavailable,
    destroy: unavailable,
    observe: unavailable,
    imageExists: unavailable,
  };
}

/** One adapter per target kind. */
export function createProvisionerRegistry(
  deps: ProvisionerDeps = {},
): Record<TargetKind, ProvisionerAdapter> {
  return {
    simulated: createSimulatedAdapter(deps.fs),
    local_docker: notImplemented('local_docker'),
    aws: notImplemented('aws'),
  };
}
