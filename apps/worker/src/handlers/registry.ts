import type { OperationType } from '@cloudforge/contracts';
import type { OperationHandler } from '../consumer/context.js';
import { analyzeHandler } from './analyze.js';
import { applyHandler } from './apply.js';
import { destroyHandler } from './destroy.js';
import { noopHandler } from './noop.js';
import { prepareHandler } from './prepare.js';
import { reconcileHandler } from './reconcile.js';

export type HandlerRegistry = Partial<Record<OperationType, OperationHandler>>;

const OPERATION_TYPES: readonly OperationType[] = ['analyze', 'apply', 'destroy', 'prepare', 'reconcile'];

/**
 * Handlers the worker runs. `analyze` (CF-048), `prepare` (CF-050), `apply` (CF-052), `destroy` (CF-053)
 * and `reconcile` (CF-054) are real. The test-only `noop` handler is registered for the other types when `NODE_ENV`
 * is exactly `test`; no type is left without a real handler.
 */
export function createRegistry(nodeEnv: string): HandlerRegistry {
  const noops: HandlerRegistry =
    nodeEnv === 'test' ? Object.fromEntries(OPERATION_TYPES.map((type) => [type, noopHandler])) : {};
  return {
    ...noops,
    analyze: analyzeHandler,
    apply: applyHandler,
    destroy: destroyHandler,
    prepare: prepareHandler,
    reconcile: reconcileHandler,
  };
}
