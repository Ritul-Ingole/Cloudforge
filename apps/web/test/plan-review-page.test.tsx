import type { PlanDto } from '@cloudforge/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PlanReviewPage from '../src/app/o/[orgSlug]/environments/[envId]/plans/[planId]/page';
import { resetNavigation, router, setParams } from './navigation-mock';
import {
  DIGEST,
  ENV_ID,
  PLAN_ID,
  REJECTED_PLAN_ID,
  REAL_REJECTED_ERROR,
  makePlan,
  makePlanEnvironment,
  makeRejectedPlan,
} from './plans-fixtures';
import { PROJECT_ID, base, makeOperation, page } from './projects-fixtures';
import { makeTarget, renderAs } from './settings-fixtures';
import { errorBody } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

beforeEach(() => {
  resetNavigation();
  setParams({ envId: ENV_ID, planId: PLAN_ID });
});

const APPROVAL = {
  id: '0193f6a2-0000-7000-8000-000000000900',
  planId: PLAN_ID,
  executionPlanId: makePlan().executionPlan?.id ?? '',
  status: 'active',
  approver: { kind: 'user', id: null, displayName: 'Carol' },
  costCeilingUsdPerHour: '0',
  bindingDigest: 'x',
  expiresAt: '2099-01-01T00:00:00.000Z',
  consumedAt: null,
  invalidatedReason: null,
  createdAt: '2027-01-05T10:00:00.000Z',
};

function routes(plan: PlanDto, over: Record<string, unknown> = {}, kind: 'simulated' | 'aws' = 'simulated') {
  return {
    [`GET ${base}/plans/${plan.id}`]: { body: plan },
    [`GET ${base}/environments/${plan.environmentId}`]: {
      body: makePlanEnvironment({
        id: plan.environmentId,
        ...(kind === 'aws'
          ? { target: { id: makeTarget(2, 'prod-aws', 'aws').id, name: 'prod-aws', kind: 'aws' as const } }
          : {}),
      }),
    },
    [`GET ${base}/targets`]: { body: [makeTarget(2, 'prod-aws', 'aws')] },
    [`GET ${base}/operations`]: { body: page([]) },
    ...over,
  } as never;
}

async function show(
  role: Parameters<typeof renderAs>[0],
  plan: PlanDto,
  over: Record<string, unknown> = {},
  kind: 'simulated' | 'aws' = 'simulated',
) {
  setParams({ envId: plan.environmentId, planId: plan.id });
  const view = renderAs(role, <PlanReviewPage />, routes(plan, over, kind));
  await screen.findByRole('heading', { name: 'Plan for demo-env' });
  return view;
}

const nextStep = () => screen.getByRole('region', { name: 'Next step' });

describe('S-14 header and sections', () => {
  it('shows the plan, the environment status, the digest and the versions', async () => {
    await show('developer', makePlan());
    expect(screen.getByText('Awaiting approval')).toBeTruthy();
    expect(screen.getByText('Not deployed')).toBeTruthy();
    expect(screen.getByText(makePlan().planDigest as string)).toBeTruthy();
    const versions = screen.getByText('Versions').closest('details') as HTMLElement;
    expect(versions.textContent).toContain('Compiler 1.0.0');
    expect(versions.textContent).toContain('Policy 1.0.0+org.1');
    for (const name of ['Graph', 'Cost', 'Policy', 'Alternatives', 'Explanations', 'Execution plan']) {
      expect(screen.getByRole('heading', { level: 2, name })).toBeTruthy();
    }
  });

  it('shows the graph with its text alternative, the resources tab, and the cost without inventing a total', async () => {
    await show('developer', makePlan());
    expect(screen.getByRole('table', { name: 'Components in the plan graph' })).toBeTruthy();
    await userEvent.click(screen.getByRole('tab', { name: 'Resources' }));
    expect(await screen.findByRole('region', { name: 'Resources of db' })).toBeTruthy();
    expect(screen.getAllByText('$0.00 (local)').length).toBeGreaterThan(0);
  });

  it('marks the selected alternative and shows the execution plan with its change counts', async () => {
    await show('developer', makePlan());
    const table = screen.getByRole('table', { name: 'Planning profiles compared' });
    expect(within(table).getAllByRole('row')[1]?.textContent).toContain('Selected');
    expect(screen.getByRole('list', { name: 'Change counts' }).textContent).toContain('4 to create');
    expect(screen.getByText('The execution plan matches the compiled plan.')).toBeTruthy();
  });

  it('shows 404 as not found, and a plan of another environment as not found', async () => {
    renderAs(
      'developer',
      <PlanReviewPage />,
      routes(makePlan(), { [`GET ${base}/plans/${PLAN_ID}`]: { status: 404, body: errorBody('NOT_FOUND') } }),
    );
    expect(await screen.findByText('Not found')).toBeTruthy();
    setParams({ envId: '0193f6a2-0000-7000-8000-00000000ffff', planId: PLAN_ID });
    renderAs('developer', <PlanReviewPage />, routes(makePlan()));
    expect(await screen.findByText('This plan does not belong to this environment.')).toBeTruthy();
  });
});

describe('S-14 primary action by plan state', () => {
  it('compiled: Prepare, and the answer is "Requested", not success', async () => {
    const op = makeOperation({ type: 'prepare', status: 'queued', planId: PLAN_ID, environmentId: ENV_ID });
    const { calls } = await show('developer', makePlan({ status: 'compiled', executionPlan: null }), {
      [`POST ${base}/plans/${PLAN_ID}/prepare`]: {
        status: 202,
        body: { plan: makePlan({ status: 'preparing' }), operation: op },
      },
    });
    await userEvent.click(within(nextStep()).getByRole('button', { name: 'Prepare' }));
    const status = await within(nextStep()).findByRole('status');
    expect(status.textContent).toContain('Requested: Preparing was requested.');
    expect(status.textContent).toContain(`Operation ${op.id}`);
    expect(within(status).getByRole('link', { name: op.id }).getAttribute('href')).toBe(
      `/o/acme/operations/${op.id}`,
    );
    expect(status.textContent).toContain('changes only when the server reports it');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    // The badge still shows what the server last said.
    expect(screen.getByText('Compiled')).toBeTruthy();
  });

  it('preparing: progress with the operation id as plain text and a Cancel button', async () => {
    const op = makeOperation({ type: 'prepare', status: 'running', planId: PLAN_ID, environmentId: ENV_ID });
    const { calls } = await show('developer', makePlan({ status: 'preparing', executionPlan: null }), {
      [`GET ${base}/operations`]: { body: page([op]) },
      [`POST ${base}/plans/${PLAN_ID}/cancel`]: {
        body: makePlan({ status: 'cancelled', executionPlan: null }),
      },
    });
    const link = await within(nextStep()).findByRole('link', { name: op.id });
    expect(link.getAttribute('href')).toBe(`/o/acme/operations/${op.id}`);
    expect(nextStep().textContent).toContain(`Preparing the plan (operation ${op.id}).`);
    await userEvent.click(within(nextStep()).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(calls.some((c) => c.path.endsWith('/cancel'))).toBe(true);
    });
  });

  it('awaiting approval: "Review and approve" opens the dialog for a developer on a simulated target', async () => {
    await show('developer', makePlan());
    await userEvent.click(within(nextStep()).getByRole('button', { name: 'Review and approve' }));
    expect(await screen.findByRole('dialog', { name: 'Approve plan' })).toBeTruthy();
  });

  it('never offers approval to a viewer', async () => {
    await show('viewer', makePlan());
    expect(within(nextStep()).queryByRole('button')).toBeNull();
    expect(within(nextStep()).getByText('Your role cannot approve plans.')).toBeTruthy();
  });

  it('offers AWS approval to an owner with the account ID, and not to a developer', async () => {
    const aws = makePlan();
    const view = await show('owner', aws, {}, 'aws');
    await userEvent.click(within(nextStep()).getByRole('button', { name: 'Review and approve' }));
    const dialog = await screen.findByRole('dialog', { name: 'Approve AWS changes' });
    await waitFor(() => {
      expect(dialog.textContent).toContain('AWS · account 123456789012');
    });
    expect(within(dialog).getByRole('button', { name: 'Approve AWS changes' })).toBeTruthy();
    view.unmount();
    await show('developer', aws, {}, 'aws');
    expect(within(nextStep()).queryByRole('button')).toBeNull();
    expect(
      within(nextStep()).getByText('Approving AWS changes needs the plans.approve_aws permission.'),
    ).toBeTruthy();
  });

  it('approved: Apply sends the approval id and shows "Requested" with the operation id', async () => {
    const op = makeOperation({ type: 'apply', status: 'queued', planId: PLAN_ID, environmentId: ENV_ID });
    const { calls } = await show(
      'developer',
      makePlan({ status: 'approved', activeApproval: APPROVAL as never }),
      {
        [`POST ${base}/plans/${PLAN_ID}/apply`]: { status: 202, body: { operation: op } },
      },
    );
    await userEvent.click(within(nextStep()).getByRole('button', { name: 'Apply' }));
    const status = await within(nextStep()).findByRole('status');
    expect(status.textContent).toContain('Requested: Apply was requested.');
    expect(status.textContent).toContain(`Operation ${op.id}`);
    const post = calls.find((c) => c.path.endsWith('/apply'));
    expect(post?.body).toEqual({ approvalId: APPROVAL.id });
    expect(screen.getByText('Approved')).toBeTruthy();
  });

  it('approved: Revoke approval asks first', async () => {
    const { calls } = await show(
      'developer',
      makePlan({ status: 'approved', activeApproval: APPROVAL as never }),
      {
        [`DELETE ${base}/approvals/${APPROVAL.id}`]: { body: { ...APPROVAL, status: 'revoked' } },
      },
    );
    await userEvent.click(within(nextStep()).getByRole('button', { name: 'Revoke approval' }));
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    const dialog = await screen.findByRole('dialog', { name: 'Revoke this approval?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Revoke approval' }));
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'DELETE')).toBe(true);
    });
  });

  for (const status of ['applied', 'failed', 'cancelled'] as const) {
    it(`${status}: read-only, no action`, async () => {
      await show('owner', makePlan({ status }));
      expect(within(nextStep()).queryByRole('button')).toBeNull();
    });
  }

  it('expired and superseded: approve is disabled and says why', async () => {
    const expired = await show('developer', makePlan({ status: 'expired' }));
    expect(
      within(nextStep()).getByRole<HTMLButtonElement>('button', { name: 'Review and approve' }).disabled,
    ).toBe(true);
    expect(
      within(nextStep()).getByText('This plan expired and can no longer be approved. Create a new plan.'),
    ).toBeTruthy();
    expect(
      within(nextStep()).getByRole('button', { name: 'Review and approve' }).getAttribute('aria-describedby'),
    ).toBe('approve-blocked');
    expired.unmount();
    await show('developer', makePlan({ status: 'superseded' }));
    expect(
      within(nextStep()).getByRole<HTMLButtonElement>('button', { name: 'Review and approve' }).disabled,
    ).toBe(true);
    expect(
      within(nextStep()).getByText('A newer plan replaced this one, so it can no longer be approved.'),
    ).toBeTruthy();
  });

  it('awaiting approval with an execution plan that has expired: disabled with the reason', async () => {
    const plan = makePlan();
    const old = {
      ...plan,
      executionPlan:
        plan.executionPlan === null ? null : { ...plan.executionPlan, expiresAt: '2001-01-01T00:00:00.000Z' },
    };
    await show('developer', old);
    expect(
      within(nextStep()).getByRole<HTMLButtonElement>('button', { name: 'Review and approve' }).disabled,
    ).toBe(true);
    expect(
      within(nextStep()).getByText('The execution plan expired. Create a new plan to prepare it again.'),
    ).toBeTruthy();
  });
});

describe('S-14 approval from the page', () => {
  it('sends the displayed digest, and after a 201 says the plan is approved and applying was requested', async () => {
    const op = makeOperation({ type: 'apply', status: 'queued', planId: PLAN_ID, environmentId: ENV_ID });
    const { calls } = await show('developer', makePlan(), {
      [`POST ${base}/plans/${PLAN_ID}/approvals`]: {
        status: 201,
        body: { approval: APPROVAL, operation: op },
      },
    });
    await userEvent.click(within(nextStep()).getByRole('button', { name: 'Review and approve' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    const post = calls.find((c) => c.path.endsWith('/approvals'));
    expect((post?.body as { executionPlanDigest: string }).executionPlanDigest).toBe(DIGEST);
    const status = await within(nextStep()).findByRole('status');
    expect(status.textContent).toContain('The plan is approved. Applying was requested.');
    expect(status.textContent).toContain(`Operation ${op.id}`);
  });

  it('on EXECUTION_PLAN_MISMATCH "Reload plan" closes the dialog and fetches the plan again', async () => {
    const { calls } = await show('developer', makePlan(), {
      [`POST ${base}/plans/${PLAN_ID}/approvals`]: {
        status: 409,
        body: errorBody('EXECUTION_PLAN_MISMATCH'),
      },
    });
    await userEvent.click(within(nextStep()).getByRole('button', { name: 'Review and approve' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Reload plan' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    const before = calls.filter((c) => c.method === 'GET' && c.path.endsWith(`/plans/${PLAN_ID}`)).length;
    expect(before).toBeGreaterThanOrEqual(2);
  });
});

describe('S-14 rejected plan', () => {
  it('lists the real denied rule with its YAML path and links to the spec editor', async () => {
    const rejected = makeRejectedPlan();
    await show('developer', rejected);
    const section = screen.getByRole('region', { name: 'This plan was rejected' });
    expect(section.textContent).toContain('P-IMAGE-ALLOWLIST');
    expect(section.textContent).toContain('Image nginx:1.27 is not in the organization allowlist.');
    expect(section.textContent).toContain('(/spec/components/0/image)');
    const link = within(section).getByRole('link', { name: 'Edit spec' });
    expect(link.getAttribute('href')).toBe(
      `/o/acme/projects/${PROJECT_ID}/specs/0193f6a2-0000-7000-8000-000000000555`,
    );
    expect(within(nextStep()).queryByRole('button')).toBeNull();
    expect(screen.getByText('A rejected plan has no execution plan.')).toBeTruthy();
    expect(REJECTED_PLAN_ID).toBe(rejected.id);
    expect(REAL_REJECTED_ERROR.error.details[0]?.meta?.planId).toBe(rejected.id);
  });

  it('hides "Edit spec" from a viewer', async () => {
    await show('viewer', makeRejectedPlan());
    expect(screen.queryByRole('link', { name: 'Edit spec' })).toBeNull();
  });
});

describe('S-14 re-plan with another profile', () => {
  const doc = (p: PlanDto) => p.document as unknown as { alternatives: unknown[] };
  const withAlternative = () => {
    const plan = makePlan();
    doc(plan).alternatives = [
      {
        profile: 'balanced',
        feasible: true,
        infeasibleReasons: [],
        cost: {
          status: 'exact',
          hourlyUsd: '0',
          totalUsd: '0',
          oneTimeUsd: '0',
          lineItems: [],
          assumptions: [],
          pricingVersion: 'x',
        },
        policy: [],
        scores: { costPerHourUsd: '0', estimatedReadySeconds: 3, isolation: 100, parity: null },
        ir: { resources: [] },
      },
    ];
    return plan;
  };

  it('creates a new plan with that profile and opens it', async () => {
    const created = makePlan({ id: '0193f6a2-0000-7000-8000-000000000777' });
    const { calls } = await show('developer', withAlternative(), {
      [`POST ${base}/environments/${ENV_ID}/plans`]: { status: 201, body: created },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Re-plan with the balanced profile' }));
    await waitFor(() => {
      expect(router.push).toHaveBeenCalledWith(`/o/acme/environments/${ENV_ID}/plans/${created.id}`);
    });
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      planningProfile: 'balanced',
      prepare: true,
    });
  });

  it('opens the stored rejected plan when the new plan is rejected', async () => {
    await show('developer', withAlternative(), {
      [`POST ${base}/environments/${ENV_ID}/plans`]: { status: 422, body: REAL_REJECTED_ERROR },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Re-plan with the balanced profile' }));
    await waitFor(() => {
      expect(router.push).toHaveBeenCalledWith(`/o/acme/environments/${ENV_ID}/plans/${REJECTED_PLAN_ID}`);
    });
  });

  it('is disabled while the environment is busy', async () => {
    await show('developer', withAlternative(), {
      [`GET ${base}/environments/${ENV_ID}`]: {
        body: makePlanEnvironment({ activeOperationId: '0193f6a2-0000-7000-8000-000000000444' }),
      },
    });
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Re-plan with the balanced profile' }).disabled,
    ).toBe(true);
    expect(screen.getByText('The environment is busy with another operation.')).toBeTruthy();
  });
});

describe('S-14 tolerates a plan document with missing sections', () => {
  it('says "not available" instead of failing', async () => {
    const plan = makePlan({ document: { documentVersion: 1, status: 'feasible' } });
    await show('developer', plan);
    expect(screen.getByText('The graph is not available for this plan.')).toBeTruthy();
    expect(screen.getByText('Cost is not available for this plan.')).toBeTruthy();
    expect(screen.getByText('No policy results are available.')).toBeTruthy();
    expect(screen.getByText('No alternatives are available.')).toBeTruthy();
    expect(screen.getByText('No explanations are available.')).toBeTruthy();
  });
});
