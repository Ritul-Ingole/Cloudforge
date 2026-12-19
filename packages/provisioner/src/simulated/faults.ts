import { FAILURE_CODES } from '@cloudforge/contracts';
import type { FailureCode, SimulatorFault } from '@cloudforge/contracts';
import { AdapterError } from '../types.js';

type Point = SimulatorFault['point'];

/** The code of a plain `fail` at each point. */
const DEFAULT_CODE: Record<Point, FailureCode> = {
  build: 'BUILD_FAILED',
  plan: 'TF_PLAN_FAILED',
  apply: 'TF_APPLY_FAILED',
  health: 'HEALTH_CHECK_FAILED',
  destroy: 'TF_DESTROY_FAILED',
  observe: 'TARGET_UNAVAILABLE',
};

const key = (f: SimulatorFault): string => `${f.point}:${f.mode}`;

/**
 * Takes the next fault for `point`, or `null`. Faults with the same `<point>:<mode>` are consumed in list order:
 * the first one is used `times` times, then the next one. The counter lives in `counters` (the caller writes it
 * to the state file). A fault the caller says does not apply (`applies` false) is skipped and not consumed.
 * Counters of faults that apply to other calls are never touched.
 */
export function takeFault(
  faults: readonly SimulatorFault[],
  counters: Record<string, number>,
  point: Point,
  applies: (fault: SimulatorFault) => boolean = () => true,
): SimulatorFault | null {
  const seen = new Map<string, number>(); // sum of `times` of the entries before this one, per key
  for (const fault of faults) {
    const k = key(fault);
    const before = seen.get(k) ?? 0;
    seen.set(k, before + fault.times);
    if (fault.point !== point) continue;
    const used = counters[k] ?? 0;
    if (used < before || used >= before + fault.times) continue; // an earlier entry is still live, or this one is spent
    if (!applies(fault)) continue;
    counters[k] = used + 1;
    return fault;
  }
  return null;
}

/** The code a fault gives: `lock_held` is `TF_LOCK_HELD`, a configured known code wins, else the point's default. */
export function faultCode(fault: SimulatorFault): FailureCode {
  if (fault.mode === 'lock_held') return 'TF_LOCK_HELD';
  if (fault.code !== undefined && Object.hasOwn(FAILURE_CODES, fault.code)) return fault.code as FailureCode;
  return DEFAULT_CODE[fault.point];
}

export function faultError(fault: SimulatorFault): AdapterError {
  return new AdapterError(faultCode(fault), `Simulated ${fault.point} fault (${fault.mode}).`);
}

/** The abort reason as an Error (the same object when it already is one). */
function reasonOf(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error('The operation was aborted.', { cause: reason });
}

/** Waits until the signal aborts, then rejects with its reason (the `hang` fault). */
export function hang(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    if (signal.aborted) {
      reject(reasonOf(signal));
      return;
    }
    signal.addEventListener(
      'abort',
      () => {
        reject(reasonOf(signal));
      },
      { once: true },
    );
  });
}
