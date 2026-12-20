import type { ApprovePlanRequest, PlanDto } from '@cloudforge/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalDialog, approvalError } from '../src/components/domain/ApprovalDialog';
import { ApiError } from '@cloudforge/api-client';
import { DIGEST, PLAN_ID, makePlan } from './plans-fixtures';
import { ORG, base, makeOperation } from './projects-fixtures';
import { resetNavigation } from './navigation-mock';
import { renderAs } from './settings-fixtures';
import { deferred, errorBody } from './test-utils';
import type { Call } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));
beforeEach(() => {
  resetNavigation();
});

const approvalDto = (plan: PlanDto) => ({
  id: '0193f6a2-0000-7000-8000-000000000900',
  planId: plan.id,
  executionPlanId: plan.executionPlan?.id ?? '',
  status: 'active',
  approver: { kind: 'user', id: null, displayName: 'Carol' },
  costCeilingUsdPerHour: '0.05',
  bindingDigest: 'x',
  expiresAt: '2099-01-01T00:00:00.000Z',
  consumedAt: null,
  invalidatedReason: null,
  createdAt: '2027-01-05T10:00:00.000Z',
});

async function open(
  plan: PlanDto,
  opts: {
    kind?: 'aws' | 'simulated';
    accountId?: string | null;
    reply?: unknown;
    role?: 'developer' | 'owner';
    onApproved?: () => void;
    onReload?: () => void;
  } = {},
) {
  const sent: Call[] = [];
  const view = renderAs(
    opts.role ?? 'developer',
    <ApprovalDialog
      plan={plan}
      targetKind={opts.kind ?? 'simulated'}
      accountId={opts.accountId ?? null}
      open
      onOpenChange={vi.fn()}
      onReload={opts.onReload ?? vi.fn()}
      onApproved={opts.onApproved ?? vi.fn()}
    />,
    {
      [`POST ${base}/plans/${plan.id}/approvals`]: (call: Call) => {
        sent.push(call);
        return opts.reply === undefined
          ? { status: 201, body: { approval: approvalDto(plan), operation: null } }
          : (opts.reply as never);
      },
    },
  );
  await screen.findByRole('dialog');
  return { ...view, sent };
}

const withCost = (cost: PlanDto['cost']) => makePlan({ cost });
const dialog = () => screen.getByRole('dialog');
const approveButton = () =>
  within(dialog()).getByRole<HTMLButtonElement>('button', { name: /^Approve( AWS changes)?$|Approving…/ });
const ceiling = () => within(dialog()).getByLabelText<HTMLInputElement>('Cost ceiling (USD per hour)');

describe('ApprovalDialog: what it sends', () => {
  it('sends the digest of the plan on screen, the ceiling, the expiry and applyImmediately', async () => {
    const plan = withCost({ status: 'estimated', hourlyUsd: '0.04' });
    const { sent } = await open(plan);
    expect(ceiling().value).toBe('0.04');
    await userEvent.selectOptions(within(dialog()).getByLabelText('Approval expires after'), '240');
    await userEvent.type(within(dialog()).getByLabelText('Comment (optional)'), ' ok ');
    await userEvent.click(approveButton());
    await waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    const body = sent[0]?.body as ApprovePlanRequest;
    expect(body).toEqual({
      executionPlanDigest: DIGEST,
      acknowledgedCostUsdPerHour: '0.04',
      expiresInMinutes: 240,
      applyImmediately: true,
      comment: 'ok',
    });
    expect(sent[0]?.path).toBe(`/v1/orgs/${ORG}/plans/${PLAN_ID}/approvals`);
  });

  it('offers exactly 15 minutes, 1 hour, 4 hours and 24 hours, with 1 hour selected', async () => {
    await open(withCost({ status: 'estimated', hourlyUsd: '0.04' }));
    const select = within(dialog()).getByLabelText<HTMLSelectElement>('Approval expires after');
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      ['15', '15 minutes'],
      ['60', '1 hour'],
      ['240', '4 hours'],
      ['1440', '24 hours'],
    ]);
    expect(select.value).toBe('60');
  });

  it('can approve without applying', async () => {
    const { sent } = await open(withCost({ status: 'estimated', hourlyUsd: '0.04' }));
    await userEvent.click(within(dialog()).getByRole('checkbox', { name: 'Apply immediately' }));
    await userEvent.click(approveButton());
    await waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect((sent[0]?.body as ApprovePlanRequest).applyImmediately).toBe(false);
  });

  it('shows the target kind, the short digest and the change counts', async () => {
    await open(makePlan());
    expect(dialog().textContent).toContain('Simulated');
    expect(dialog().textContent).toContain(DIGEST.slice(0, 12));
    expect(dialog().textContent).toContain('4 create, 0 update, 0 replace, 0 delete');
  });

  it('passes the response to the page', async () => {
    const onApproved = vi.fn();
    const operation = makeOperation({
      id: '0193f6a2-0000-7000-8000-000000000901',
      type: 'apply',
      status: 'queued',
    });
    await open(makePlan(), {
      onApproved,
      reply: { status: 201, body: { approval: approvalDto(makePlan()), operation } },
    });
    await userEvent.click(approveButton());
    await waitFor(() => {
      expect(onApproved).toHaveBeenCalledTimes(1);
    });
    expect(onApproved.mock.calls[0]?.[0]).toMatchObject({ operation: { id: operation.id } });
  });

  it('blocks a double submit', async () => {
    const reply = deferred<{ status: number; body: unknown }>();
    const { sent } = await open(makePlan(), { reply: reply.promise });
    await userEvent.click(approveButton());
    expect(approveButton().disabled).toBe(true);
    expect(approveButton().textContent).toBe('Approving…');
    await userEvent.click(approveButton());
    expect(sent).toHaveLength(1);
    reply.resolve({ status: 201, body: { approval: approvalDto(makePlan()), operation: null } });
  });
});

describe('ApprovalDialog: the cost ceiling', () => {
  it('rejects a value below the estimate and sends nothing', async () => {
    const { sent } = await open(withCost({ status: 'estimated', hourlyUsd: '0.0416' }));
    await userEvent.clear(ceiling());
    await userEvent.type(ceiling(), '0.04');
    await userEvent.click(approveButton());
    expect(
      await within(dialog()).findByText('The ceiling cannot be below the estimate of $0.0416 per hour.'),
    ).toBeTruthy();
    expect(ceiling().getAttribute('aria-invalid')).toBe('true');
    expect(ceiling().getAttribute('aria-describedby')).toContain('ceiling-error');
    expect(sent).toHaveLength(0);
  });

  it('accepts the estimate written with more zeros and any higher value (decimal strings, no floats)', async () => {
    const { sent } = await open(withCost({ status: 'estimated', hourlyUsd: '0.1' }));
    await userEvent.clear(ceiling());
    await userEvent.type(ceiling(), '0.100000');
    await userEvent.click(approveButton());
    await waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect((sent[0]?.body as ApprovePlanRequest).acknowledgedCostUsdPerHour).toBe('0.100000');
  });

  it('rejects text that is not an amount', async () => {
    await open(withCost({ status: 'estimated', hourlyUsd: '0.04' }));
    await userEvent.clear(ceiling());
    await userEvent.type(ceiling(), '1e3');
    await userEvent.click(approveButton());
    expect(await within(dialog()).findByText(/Enter an amount in USD per hour/)).toBeTruthy();
  });

  it('says the ceiling can only be raised', async () => {
    await open(withCost({ status: 'estimated', hourlyUsd: '0.04' }));
    expect(
      within(dialog()).getByText('At least the estimate of $0.04 per hour. You can only raise it.'),
    ).toBeTruthy();
  });
});

describe('ApprovalDialog: acknowledgements', () => {
  it('shows the unknown-cost checkbox only for partial and unknown cost, and sends the flag', async () => {
    for (const status of ['exact', 'estimated', 'provisional'] as const) {
      const { unmount } = await open(withCost({ status, hourlyUsd: '0.04' }));
      expect(within(dialog()).queryByRole('checkbox', { name: /cost of this plan is unknown/ })).toBeNull();
      unmount();
    }
    const { sent } = await open(withCost({ status: 'unknown', hourlyUsd: null }));
    const box = within(dialog()).getByRole('checkbox', {
      name: 'I accept that the cost of this plan is unknown',
    });
    await userEvent.click(approveButton());
    expect(await within(dialog()).findByText('Confirm that you accept the unknown cost.')).toBeTruthy();
    expect(sent).toHaveLength(0);
    await userEvent.click(box);
    await userEvent.click(approveButton());
    await waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect(sent[0]?.body).toMatchObject({ acknowledgeUnknownCost: true, acknowledgedCostUsdPerHour: '0' });
  });

  it('does not send the unknown-cost flag when the cost is known', async () => {
    const { sent } = await open(withCost({ status: 'estimated', hourlyUsd: '0.04' }));
    await userEvent.click(approveButton());
    await waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect(sent[0]?.body).not.toHaveProperty('acknowledgeUnknownCost');
  });

  it('asks for confirmation of a provisional cost before approving', async () => {
    const { sent } = await open(withCost({ status: 'provisional', hourlyUsd: '0.04' }), {
      kind: 'aws',
      accountId: '123456789012',
      role: 'owner',
    });
    await userEvent.click(approveButton());
    expect(
      await within(dialog()).findByText('Confirm that you understand the cost is provisional.'),
    ).toBeTruthy();
    expect(sent).toHaveLength(0);
    await userEvent.click(within(dialog()).getByRole('checkbox', { name: /cost is provisional/ }));
    await userEvent.click(approveButton());
    await waitFor(() => {
      expect(sent).toHaveLength(1);
    });
  });
});

describe('ApprovalDialog: AWS', () => {
  it('uses the label "Approve AWS changes" and shows the account ID', async () => {
    await open(makePlan(), { kind: 'aws', accountId: '123456789012', role: 'owner' });
    expect(within(dialog()).getByRole('button', { name: 'Approve AWS changes' })).toBeTruthy();
    expect(dialog().textContent).toContain('AWS · account 123456789012');
  });

  it('says when the account ID is unavailable', async () => {
    await open(makePlan(), { kind: 'aws', accountId: null, role: 'owner' });
    expect(dialog().textContent).toContain('AWS · account ID unavailable');
  });

  it('uses "Approve" for other targets', async () => {
    await open(makePlan());
    expect(within(dialog()).getByRole('button', { name: 'Approve' })).toBeTruthy();
  });
});

describe('ApprovalDialog: the server refuses', () => {
  const refuse = (status: number, code: string, details?: unknown[]) => ({
    status,
    body: { error: { ...errorBody(code, 'Refused.').error, ...(details ? { details } : {}) } },
  });
  const cases: [string, ReturnType<typeof refuse>, RegExp][] = [
    ['FORBIDDEN', refuse(403, 'FORBIDDEN'), /don't have permission to approve/],
    ['SELF_APPROVAL_FORBIDDEN', refuse(403, 'SELF_APPROVAL_FORBIDDEN'), /requires a different person/],
    ['PLAN_NOT_READY', refuse(409, 'PLAN_NOT_READY'), /not ready to approve/],
    ['ENVIRONMENT_BUSY', refuse(409, 'ENVIRONMENT_BUSY'), /busy with another operation/],
    [
      'approval.unknown_cost_not_allowed',
      refuse(422, 'POLICY_DENIED', [{ code: 'approval.unknown_cost_not_allowed', message: 'x' }]),
      /does not allow approving a plan whose cost is unknown/,
    ],
    [
      'approval.ceiling_below_estimate',
      refuse(422, 'POLICY_DENIED', [{ code: 'approval.ceiling_below_estimate', message: 'x' }]),
      /ceiling is below the estimated cost/,
    ],
  ];
  for (const [name, reply, text] of cases) {
    it(`shows ${name} inline and moves focus to it`, async () => {
      await open(makePlan(), { reply });
      await userEvent.click(approveButton());
      const alert = await within(dialog()).findByRole('alert');
      expect(alert.textContent).toMatch(text);
      expect(within(alert).queryByRole('button', { name: 'Reload plan' })).toBeNull();
      await waitFor(() => {
        expect(document.activeElement).toBe(alert);
      });
    });
  }

  it('offers "Reload plan" for EXECUTION_PLAN_MISMATCH and calls the page', async () => {
    const onReload = vi.fn();
    await open(makePlan(), { reply: refuse(409, 'EXECUTION_PLAN_MISMATCH'), onReload });
    await userEvent.click(approveButton());
    const alert = await within(dialog()).findByRole('alert');
    expect(alert.textContent).toContain('The execution plan changed after you opened this page.');
    await userEvent.click(within(alert).getByRole('button', { name: 'Reload plan' }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('keeps the dialog open after a refusal and lets the user try again', async () => {
    const { sent } = await open(makePlan(), { reply: refuse(409, 'ENVIRONMENT_BUSY') });
    await userEvent.click(approveButton());
    await within(dialog()).findByRole('alert');
    expect(approveButton().disabled).toBe(false);
    await userEvent.click(approveButton());
    await waitFor(() => {
      expect(sent).toHaveLength(2);
    });
  });
});

describe('approvalError', () => {
  it('uses the server message for an unknown refusal and a generic one for a non-API error', () => {
    expect(
      approvalError(new ApiError({ status: 422, code: 'POLICY_DENIED', message: 'Nope.' })).message,
    ).toBe('Nope.');
    expect(approvalError(new Error('x')).message).toBe('An unexpected error occurred.');
    expect(approvalError(new ApiError({ status: 0, code: 'NETWORK', message: 'x' })).message).toMatch(
      /Check your connection/,
    );
  });
});
