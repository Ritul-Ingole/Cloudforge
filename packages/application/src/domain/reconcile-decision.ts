import type { EnvironmentStatus, PlanStatus } from '@cloudforge/contracts';
import { ENVIRONMENT_TRANSITIONS } from './state-machines.js';

/**
 * Why a reconcile operation exists. It is stored in `operations.reason`.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#55-reconcile
 */
export type ReconcileReason = 'outcome_unknown_apply' | 'outcome_unknown_destroy' | 'periodic' | 'admin';

/** The part of an observed resource that classification reads. The provisioner type satisfies it. */
export type ObservedRef = {
  address: string | null;
  type: string;
  providerId: string;
  labels: Record<string, string>;
  present: boolean;
};

export type Observation = {
  classification: 'consistent' | 'partial' | 'absent';
  /** Owned resources that the expected plan does not contain. Reported only. */
  orphans: ObservedRef[];
  /** `null` when no health check ran (only a consistent observation is checked). */
  healthy: boolean | null;
  /** Set when the observation itself failed. The handler then fails the operation instead of deciding. */
  error: string | null;
};

export type ReconcileDecisionInput = {
  reason: ReconcileReason;
  observation: Observation;
  envStatus: EnvironmentStatus;
  consecutiveHealthFailures: number;
  deleteIntent: boolean;
  /** Earlier destroy operations of the environment that ended unknown, not counting the triggering one. */
  reDestroyCount: number;
};

export type ReconcileDecision = {
  env: EnvironmentStatus | 'unchanged';
  plan: PlanStatus | 'unchanged';
  newOperation: 'destroy' | null;
  consecutiveHealthFailures: number;
};

/** Consecutive unhealthy periodic checks that make an environment `degraded`. */
export const DEGRADED_AFTER_FAILURES = 3;
/** Destroys that may follow an unknown destroy before the environment needs intervention. */
export const MAX_RE_DESTROYS = 2;

/**
 * Sorts the observed resources of one environment against the expected addresses (code-point order is kept by
 * the caller). A resource is owned when its `cloudforge.env` label is `environmentId`. An orphan is an owned,
 * present resource whose address is not expected.
 *
 * `absent`: no expected resource is present. `consistent`: every expected resource is present (and there is at
 * least one). Otherwise `partial`. With `orphansCountAsPresent` (destroy reasons) a leftover orphan keeps the
 * environment from being `absent`, because the destroy must have removed everything it owns.
 */
export function classifyObservation(input: {
  environmentId: string;
  expected: readonly string[];
  observed: readonly ObservedRef[];
  orphansCountAsPresent?: boolean;
}): Pick<Observation, 'classification' | 'orphans'> {
  const expected = new Set(input.expected);
  const owned = input.observed.filter((r) => r.present && r.labels['cloudforge.env'] === input.environmentId);
  const presentExpected = new Set(
    owned.flatMap((r) => (r.address !== null && expected.has(r.address) ? [r.address] : [])),
  );
  const orphans = owned.filter((r) => r.address === null || !expected.has(r.address));
  let classification: Observation['classification'];
  if (presentExpected.size === 0) {
    classification = input.orphansCountAsPresent === true && orphans.length > 0 ? 'partial' : 'absent';
  } else if (presentExpected.size === expected.size) {
    classification = 'consistent';
  } else {
    classification = 'partial';
  }
  return { classification, orphans };
}

/** True when `from -> to` is an edge of the environment state table. */
export function hasEnvironmentEdge(from: EnvironmentStatus, to: EnvironmentStatus): boolean {
  return ENVIRONMENT_TRANSITIONS.some((t) => t.from === from && t.to === to);
}

const UNCHANGED = (failures: number): ReconcileDecision => ({
  env: 'unchanged',
  plan: 'unchanged',
  newOperation: null,
  consecutiveHealthFailures: failures,
});

/**
 * The decision table of QUEUE_AND_WORKER section 5.5. Pure: it reads only its input.
 *
 * Pack gaps, decided by the owner: wherever the table names an environment status that has no edge in the
 * environment state table (`failed -> ready`, `ready|degraded -> failed`, `ready|degraded|failed ->
 * needs_intervention`), the environment stays `unchanged`. A delete intent moves the environment to `deleted`
 * only from `deleting`, and only when nothing is left. A failed observation decides nothing (the handler fails
 * the operation and the retry rules apply). For `admin`, an absent or unhealthy result counts like `partial`.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#55-reconcile
 */
export function decideReconcile(i: ReconcileDecisionInput): ReconcileDecision {
  const { observation: o } = i;
  if (o.error !== null) return UNCHANGED(i.consecutiveHealthFailures);

  const goodState = o.classification === 'consistent' && o.healthy === true;
  const edge = (to: EnvironmentStatus): EnvironmentStatus | 'unchanged' =>
    to !== i.envStatus && hasEnvironmentEdge(i.envStatus, to) ? to : 'unchanged';
  const done = (
    env: EnvironmentStatus,
    plan: ReconcileDecision['plan'],
    failures: number,
  ): ReconcileDecision => ({ env: edge(env), plan, newOperation: null, consecutiveHealthFailures: failures });

  if (i.reason === 'outcome_unknown_destroy') {
    if (o.classification === 'absent') return done('deleted', 'unchanged', i.consecutiveHealthFailures);
    if (i.deleteIntent && i.reDestroyCount < MAX_RE_DESTROYS) {
      return { ...UNCHANGED(i.consecutiveHealthFailures), newOperation: 'destroy' };
    }
    return done('needs_intervention', 'unchanged', i.consecutiveHealthFailures);
  }

  // A delete intent and nothing left: the environment is deleted, but only the destroy path may say so.
  if (i.deleteIntent && o.classification === 'absent' && i.envStatus === 'deleting') {
    return done('deleted', 'unchanged', i.consecutiveHealthFailures);
  }

  if (i.reason === 'outcome_unknown_apply') {
    return goodState ? done('ready', 'applied', 0) : done('failed', 'failed', i.consecutiveHealthFailures);
  }

  if (i.reason === 'periodic') {
    if (goodState) return done('ready', 'unchanged', 0);
    const failures = i.consecutiveHealthFailures + 1;
    return failures >= DEGRADED_AFTER_FAILURES
      ? done('degraded', 'unchanged', failures)
      : done(i.envStatus, 'unchanged', failures);
  }

  // admin
  return goodState ? done('ready', 'unchanged', 0) : done('failed', 'unchanged', i.consecutiveHealthFailures);
}
