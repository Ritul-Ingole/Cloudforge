import type { OperationDto } from '@cloudforge/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import OperationDetailPage from '../src/app/o/[orgSlug]/operations/[operationId]/page';
import { canRetryOperation, cancelState, phaseStates } from '../src/components/domain/OperationTimeline';
import { resetNavigation, setParams } from './navigation-mock';
import { base, makeOperation, uuid } from './projects-fixtures';
import { renderAs } from './settings-fixtures';
import { errorBody, makeMeta } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

const ENV = uuid(201);
const OP_ID = uuid(910);
const op = (over: Partial<OperationDto> = {}) =>
  makeOperation({
    id: OP_ID,
    type: 'apply',
    status: 'running',
    phase: 'verify_health',
    environmentId: ENV,
    projectId: null,
    analysisId: null,
    planId: uuid(911),
    ...over,
  });

beforeEach(() => {
  resetNavigation();
  setParams({ operationId: OP_ID });
});

function routes(operation: OperationDto, over: Record<string, unknown> = {}) {
  return {
    [`GET ${base}/operations/${OP_ID}`]: { body: operation },
    [`GET ${base}/operations/${OP_ID}/logs`]: { body: { items: [], nextAfterSeq: null } },
    'GET /v1/meta': { body: makeMeta() },
    [`GET ${base}/operations/${OP_ID}/diagnoses`]: { body: [] },
    ...over,
  } as never;
}

async function show(
  role: Parameters<typeof renderAs>[0],
  operation: OperationDto,
  over: Record<string, unknown> = {},
) {
  const view = renderAs(role, <OperationDetailPage />, routes(operation, over));
  await screen.findByRole('heading', { level: 1 });
  return view;
}

describe('cancel and retry rules (mirrored from the API)', () => {
  it('lets queued, running and retry-waiting operations be cancelled, except destroys and unsafe phases', () => {
    expect(cancelState(op({ status: 'queued', phase: null }))).toBe('enabled');
    expect(cancelState(op({ status: 'running', phase: 'verify_approval' }))).toBe('enabled');
    expect(cancelState(op({ status: 'retry_wait', phase: 'verify_health' }))).toBe('enabled');
    expect(cancelState(op({ status: 'running', phase: 'provision' }))).toBe('disabled');
    expect(cancelState(op({ type: 'destroy', status: 'running', phase: 'plan_destroy' }))).toBe('disabled');
    expect(cancelState(op({ type: 'destroy', status: 'queued', phase: null }))).toBe('disabled');
    expect(cancelState(op({ status: 'cancel_requested' }))).toBe('requested');
    for (const status of ['succeeded', 'failed', 'cancelled', 'outcome_unknown'] as const) {
      expect(cancelState(op({ status }))).toBe('hidden');
    }
  });

  it('offers Retry only for a failed analyze, destroy or reconcile with a retryable failure', () => {
    const retryable = { code: 'X', class: 'retryable' as const, message: 'm' };
    for (const type of ['analyze', 'destroy', 'reconcile'] as const) {
      expect(canRetryOperation(op({ type, status: 'failed', failure: retryable }))).toBe(true);
      expect(
        canRetryOperation(op({ type, status: 'failed', failure: { ...retryable, class: 'non_retryable' } })),
      ).toBe(false);
      expect(
        canRetryOperation(op({ type, status: 'failed', failure: { ...retryable, class: 'uncertain' } })),
      ).toBe(false);
      expect(canRetryOperation(op({ type, status: 'outcome_unknown', failure: retryable }))).toBe(false);
    }
    for (const type of ['prepare', 'apply'] as const) {
      expect(canRetryOperation(op({ type, status: 'failed', failure: retryable }))).toBe(false);
    }
  });

  it('marks phases done, current, failed or waiting from the operation', () => {
    expect(phaseStates(op({ status: 'running', phase: 'provision' })).map((p) => p.state)).toEqual([
      'done',
      'current',
      'pending',
      'pending',
    ]);
    expect(phaseStates(op({ status: 'failed', phase: 'verify_health' })).map((p) => p.state)).toEqual([
      'done',
      'done',
      'failed',
      'pending',
    ]);
    expect(phaseStates(op({ status: 'succeeded', phase: 'finalize' })).map((p) => p.state)).toEqual([
      'done',
      'done',
      'done',
      'done',
    ]);
    expect(phaseStates(op({ status: 'queued', phase: null })).map((p) => p.state)).toEqual([
      'pending',
      'pending',
      'pending',
      'pending',
    ]);
    expect(phaseStates(op({ status: 'outcome_unknown', phase: 'provision' })).map((p) => p.state)).toEqual([
      'done',
      'unknown',
      'pending',
      'pending',
    ]);
  });
});

describe('S-15 operation detail', () => {
  it('shows type, status, attempt N of M, who asked, links and the phases', async () => {
    await show('developer', op({ attemptCount: 2, maxAttempts: 3 }));
    expect(screen.getByRole('heading', { level: 1, name: 'Apply operation' })).toBeTruthy();
    expect(screen.getByText('Running')).toBeTruthy();
    expect(screen.getByText('2 of 3')).toBeTruthy();
    expect(screen.getByText('Alice')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open the environment' }).getAttribute('href')).toBe(
      `/o/acme/environments/${ENV}`,
    );
    expect(screen.getByRole('link', { name: 'Open the plan' }).getAttribute('href')).toBe(
      `/o/acme/environments/${ENV}/plans/${uuid(911)}`,
    );
    const phases = screen.getByRole('list', { name: 'Apply phases' });
    expect(
      within(phases)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Verify approvalDone', 'ProvisionDone', 'Verify healthIn progress', 'FinalizeWaiting']);
  });

  it('shows the failure code, class and message', async () => {
    await show(
      'developer',
      op({
        status: 'failed',
        failure: { code: 'HEALTH_CHECK_FAILED', class: 'non_retryable', message: 'web did not answer.' },
      }),
    );
    const banner = screen.getByRole('alert');
    expect(banner.textContent).toContain('This operation failed');
    expect(banner.textContent).toContain('HEALTH_CHECK_FAILED');
    expect(banner.textContent).toContain('Not retryable');
    expect(banner.textContent).toContain('web did not answer.');
  });

  it('says plainly when the outcome is unknown', async () => {
    await show('developer', op({ status: 'outcome_unknown' }));
    expect(screen.getByRole('alert').textContent).toContain('The outcome of this operation is unknown');
  });

  it('cancels, then says only "Requested"', async () => {
    const { calls } = await show('developer', op({ phase: 'verify_health' }), {
      [`POST ${base}/operations/${OP_ID}/cancel`]: { body: op({ status: 'cancel_requested' }) },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText(/^Requested: cancellation was requested\./)).toBeTruthy();
    expect(calls.filter((c) => c.path.endsWith('/cancel'))).toHaveLength(1);
  });

  it('shows a refused cancel inline', async () => {
    await show('developer', op({ phase: 'verify_health' }), {
      [`POST ${base}/operations/${OP_ID}/cancel`]: {
        status: 409,
        body: errorBody('OPERATION_NOT_CANCELLABLE', 'It is too late to cancel.'),
      },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('It is too late to cancel.')).toBeTruthy();
  });

  it('disables Cancel with the reason for a destroy and for an unsafe phase, and the reason is reachable by keyboard', async () => {
    const view = await show('owner', op({ type: 'destroy', phase: 'destroy' }));
    const wrapper = screen.getByLabelText('Cancel is disabled. This phase cannot be interrupted safely');
    expect(within(wrapper).getByRole<HTMLButtonElement>('button', { hidden: true }).disabled).toBe(true);
    await userEvent.tab();
    expect(document.activeElement).toBe(wrapper);
    view.unmount();
    await show('owner', op({ phase: 'provision' }));
    expect(screen.getByLabelText('Cancel is disabled. This phase cannot be interrupted safely')).toBeTruthy();
  });

  it('shows "Cancel requested" once the server has it', async () => {
    await show('developer', op({ status: 'cancel_requested' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel requested' }).disabled).toBe(true);
  });

  it('retries a retryable failed destroy and links the new operation', async () => {
    const created = op({ id: uuid(912), type: 'destroy', status: 'queued', phase: null });
    const { calls } = await show(
      'developer',
      op({
        type: 'destroy',
        status: 'failed',
        phase: 'destroy',
        failure: { code: 'TF_LOCKED', class: 'retryable', message: 'locked' },
      }),
      {
        [`POST ${base}/operations/${OP_ID}/retry`]: { status: 202, body: { operation: created } },
      },
    );
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const status = await screen.findByText(/^Requested: a new destroy operation was created\./);
    expect(within(status).getByRole('link', { name: created.id }).getAttribute('href')).toBe(
      `/o/acme/operations/${created.id}`,
    );
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Retry' }).disabled).toBe(true);
    expect(calls.find((c) => c.path.endsWith('/retry'))?.headers.get('idempotency-key')).toBeTruthy();
  });

  it('shows a refused retry inline', async () => {
    await show(
      'developer',
      op({
        type: 'reconcile',
        status: 'failed',
        phase: 'observe',
        failure: { code: 'X', class: 'retryable', message: 'm' },
      }),
      {
        [`POST ${base}/operations/${OP_ID}/retry`]: {
          status: 409,
          body: errorBody('ENVIRONMENT_BUSY', 'Another operation is running.'),
        },
      },
    );
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Another operation is running.')).toBeTruthy();
  });

  it('never offers Retry for apply or prepare, nor Cancel or Retry to a viewer', async () => {
    const view = await show(
      'developer',
      op({ status: 'failed', failure: { code: 'X', class: 'retryable', message: 'm' } }),
    );
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    view.unmount();
    await show('viewer', op({ phase: 'verify_health' }));
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  it('has no "Diagnose with AI" action yet', async () => {
    await show(
      'owner',
      op({ status: 'failed', failure: { code: 'X', class: 'non_retryable', message: 'm' } }),
    );
    expect(screen.queryByRole('button', { name: /Diagnose/ })).toBeNull();
  });

  it('shows 404 as not found', async () => {
    renderAs(
      'developer',
      <OperationDetailPage />,
      routes(op(), { [`GET ${base}/operations/${OP_ID}`]: { status: 404, body: errorBody('NOT_FOUND') } }),
    );
    await waitFor(() => {
      expect(screen.getByText('Not found')).toBeTruthy();
    });
  });
});

describe('S-15 AI diagnosis', () => {
  const failed = (over: Partial<OperationDto> = {}) =>
    op({
      status: 'failed',
      failure: { code: 'HEALTH_CHECK_FAILED', class: 'non_retryable', message: 'm' },
      ...over,
    });
  const disabledMeta = () => {
    const meta = makeMeta();
    return { body: { ...meta, features: { ...meta.features, aiProvider: 'disabled' } } };
  };

  it.each(['failed', 'outcome_unknown'] as const)(
    'offers "Diagnose with AI" for a %s operation to a developer',
    async (status) => {
      await show('developer', failed({ status }));
      expect(await screen.findByRole('button', { name: 'Diagnose with AI' })).toBeTruthy();
    },
  );

  it.each(['succeeded', 'running', 'queued', 'cancelled'] as const)(
    'offers no "Diagnose with AI" for a %s operation',
    async (status) => {
      await show('developer', failed({ status }));
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: 'Diagnose with AI' })).toBeNull();
      });
    },
  );

  it('offers no button to a viewer (no ai.use) but still lists diagnoses', async () => {
    const diagnosis = {
      id: uuid(960),
      operationId: OP_ID,
      report: { summary: 'Stored summary.', knownFacts: [], hypotheses: [], suggestedActions: [] },
      disclaimer: 'Advisory only — not a verified diagnosis.',
      provider: 'mock',
      modelId: null,
      createdAt: '2027-01-05T10:00:00.000Z',
    };
    await show('viewer', failed(), { [`GET ${base}/operations/${OP_ID}/diagnoses`]: { body: [diagnosis] } });
    expect(await screen.findByText('Stored summary.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Diagnose with AI' })).toBeNull();
  });

  it('does not show the panel or request the list when the deployment has AI disabled', async () => {
    const view = await show('developer', failed(), { 'GET /v1/meta': disabledMeta() });
    await waitFor(() => {
      expect(view.calls.some((c) => c.path === '/v1/meta')).toBe(true);
    });
    expect(screen.queryByRole('heading', { name: 'AI diagnosis' })).toBeNull();
    expect(view.calls.some((c) => c.path.endsWith('/diagnoses'))).toBe(false);
  });

  it('sends the diagnosis request when the button is pressed', async () => {
    const view = await show('developer', failed(), {
      [`POST ${base}/operations/${OP_ID}/diagnoses`]: {
        status: 201,
        body: {
          id: uuid(961),
          operationId: OP_ID,
          report: { summary: 'New.', knownFacts: [], hypotheses: [], suggestedActions: [] },
          disclaimer: 'Advisory only — not a verified diagnosis.',
          provider: 'mock',
          modelId: null,
          createdAt: '2027-01-05T10:00:00.000Z',
        },
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Diagnose with AI' }));
    await waitFor(() => {
      expect(view.calls.some((c) => c.method === 'POST' && c.path.endsWith('/diagnoses'))).toBe(true);
    });
  });
});
