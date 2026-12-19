import type { OperationType } from '@cloudforge/contracts';
import type { OperationHandler } from '../consumer/context.js';
import { noopHandler } from './noop.js';

export type HandlerRegistry = Partial<Record<OperationType, OperationHandler>>;

const OPERATION_TYPES: readonly OperationType[] = ['analyze', 'apply', 'destroy', 'prepare', 'reconcile'];

/**
 * Handlers the worker runs. The test-only `noop` handler is registered for every type when
 * `NODE_ENV` is exactly `test`; real handlers arrive with CF-0xx tasks.
 */
export function createRegistry(nodeEnv: string): HandlerRegistry {
  if (nodeEnv !== 'test') return {};
  return Object.fromEntries(OPERATION_TYPES.map((type) => [type, noopHandler]));
}
