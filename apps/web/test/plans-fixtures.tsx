import type { EnvironmentDto, PlanDto } from '@cloudforge/contracts';
import captured from './fixtures/plan-captures.json';
import { makeEnvironment } from './projects-fixtures';

/** A real plan captured from the running API (see .cloudforge/evidence/CF-059): the document is untouched. */
const realPlan = captured.plan as unknown as PlanDto;
const realRejected = captured.rejectedPlan as unknown as PlanDto;
export const REAL_REJECTED_ERROR = captured.rejected.body;
export const REAL_WRONG_DIGEST = captured.wrongDigest;
export const REAL_DUPLICATE_NAME = captured.duplicateName;

export const FUTURE = '2099-01-01T00:00:00.000Z';

/**
 * The captured plan awaiting approval. Only the expiry of the execution plan is moved into the future: the
 * captured one is a day after the capture, so it would read as expired when the tests run later.
 */
export function makePlan(over: Partial<PlanDto> = {}): PlanDto {
  const executionPlan =
    realPlan.executionPlan === null ? null : { ...realPlan.executionPlan, expiresAt: FUTURE };
  return { ...realPlan, executionPlan, ...over };
}

export function makeRejectedPlan(over: Partial<PlanDto> = {}): PlanDto {
  return { ...realRejected, ...over };
}

export const PLAN_ID = realPlan.id;
export const ENV_ID = realPlan.environmentId;
export const REJECTED_PLAN_ID = realRejected.id;
export const DIGEST = realPlan.executionPlan?.executionPlanDigest ?? '';

export function makePlanEnvironment(over: Partial<EnvironmentDto> = {}): EnvironmentDto {
  return makeEnvironment(1, {
    id: ENV_ID,
    name: 'demo-env',
    status: 'pending',
    spec: { id: '0193f6a2-0000-7000-8000-000000000555', name: 'gate-spec' },
    ...over,
  });
}
