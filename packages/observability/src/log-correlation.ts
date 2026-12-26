import { currentTraceIds } from './spans.js';

/**
 * A pino `mixin`: adds `traceId` and `spanId` to every log record written inside a span (OBSERVABILITY section 1).
 * Pass it to `createLogger({ mixin })`. Outside a span it adds nothing.
 */
export function traceLogMixin(): Record<string, unknown> {
  return currentTraceIds() ?? {};
}
