import type { HandlerOutcome, OperationHandler } from '../consumer/context.js';

/** What the noop handler does: walk through phases, then return an outcome or throw. */
export type NoopScript = { phases?: string[]; outcome?: HandlerOutcome; throws?: Error };

let script: NoopScript = {};

/** Test-only: sets what the next noop runs do. */
export function setNoopScript(next: NoopScript): void {
  script = next;
}

/** Test-only handler with scripted outcomes. Returns `interrupted` at a phase start during shutdown. */
export const noopHandler: OperationHandler = async (ctx) => {
  for (const phase of script.phases ?? []) {
    if (ctx.isShuttingDown()) return { kind: 'interrupted' };
    await ctx.setPhase(phase);
  }
  if (script.throws) throw script.throws;
  return script.outcome ?? { kind: 'succeeded', result: {} };
};
