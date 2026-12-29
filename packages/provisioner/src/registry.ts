import { AppError } from '@cloudforge/core';
import type { TargetKind } from '@cloudforge/contracts';
import { createLocalDockerAdapter } from './local-docker/adapter.js';
import { createSimulatedAdapter } from './simulated/adapter.js';
import { createAwsAdapter } from './aws/adapter.js';
import type { ProvisionerAdapter, ProvisionerDeps } from './types.js';

const unavailable = (): Promise<never> =>
  Promise.reject(new AppError('TARGET_UNAVAILABLE', 'adapter not implemented yet'));

/**
 * An adapter that is not built yet. Every method rejects with `TARGET_UNAVAILABLE`; none can succeed
 * silently. `aws` is real when its settings are given; the live guard decides whether it may act (CF-084).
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

/**
 * One adapter per target kind. `local_docker` is real when its settings are given (the worker always gives
 * them; the flag LOCAL_DOCKER_ENABLED is checked by the adapter's availability check).
 */
export function createProvisionerRegistry(
  deps: ProvisionerDeps = {},
): Record<TargetKind, ProvisionerAdapter> {
  return {
    simulated: createSimulatedAdapter(deps.fs),
    local_docker:
      deps.localDocker === undefined
        ? notImplemented('local_docker')
        : createLocalDockerAdapter(deps.localDocker),
    aws: deps.aws === undefined ? notImplemented('aws') : createAwsAdapter(deps.aws),
  };
}
