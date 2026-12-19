import type { OperationType } from '@cloudforge/contracts';
import type { OperationHandler } from '../consumer/context.js';
import { analyzeHandler } from './analyze.js';
import { noopHandler } from './noop.js';

export type HandlerRegistry = Partial<Record<OperationType, OperationHandler>>;

const OPERATION_TYPES: readonly OperationType[] = ['analyze', 'apply', 'destroy', 'prepare', 'reconcile'];

/**
 * Handlers the worker runs. `analyze` is real (CF-048). The test-only `noop` handler is registered for
 * the other types when `NODE_ENV` is exactly `test`; their real handlers arrive with later tasks.
 */
export function createRegistry(nodeEnv: string): HandlerRegistry {
  const noops: HandlerRegistry =
    nodeEnv === 'test' ? Object.fromEntries(OPERATION_TYPES.map((type) => [type, noopHandler])) : {};
  return { ...noops, analyze: analyzeHandler };
}
