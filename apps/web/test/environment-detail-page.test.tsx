import type { EnvironmentDto } from '@cloudforge/contracts';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import EnvironmentDetailPage from '../src/app/o/[orgSlug]/environments/[envId]/page';
import { resetNavigation, router, setLocation, setParams } from './navigation-mock';
import { base, makeEnvironment, makeOperation, page, uuid } from './projects-fixtures';
import { makePlan } from './plans-fixtures';
import { renderAs } from './settings-fixtures';
import { errorBody } from './test-utils';
import type { Call } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

const ME = uuid(1);
const ENV = makeEnvironment(1, {
  name: 'notes-preview',
  createdBy: { kind: 'user', id: ME, displayName: 'Alice' },
});
const OTHERS = makeEnvironment(1, {
  name: 'notes-preview',
  createdBy: { kind: 'user', id: uuid(9), displayName: 'Bob' },
});
const DESTROY = makeOperation({
  id: uuid(901),
  type: 'destroy',
  status: 'queued',
  phase: null,
  environmentId: ENV.id,
  projectId: null,
  analysisId: null,
});

beforeEach(() => {
  resetNavigation();
  setParams({ envId: ENV.id });
  setLocation(`/o/acme/environments/${ENV.id}`);
});

function routes(env: EnvironmentDto | (() => EnvironmentDto) = ENV, over: Record<string, unknown> = {}) {
  return {
    [`GET ${base}/environments/${ENV.id}`]: () => ({ body: typeof env === 'function' ? env() : env }),
    [`GET ${base}/environments/${ENV.id}/plans`]: { body: page([]) },
    [`GET ${base}/environments/${ENV.id}/resources`]: { body: [] },
    [`GET ${base}/environments/${ENV.id}/events`]: { body: { items: [], nextAfterSeq: null } },
    [`GET ${base}/operations`]: { body: page([]) },
    ...over,
  } as never;
}

async function show(
  role: Parameters<typeof renderAs>[0],
  env: EnvironmentDto | (() => EnvironmentDto) = ENV,
  over: Record<string, unknown> = {},
) {
  const view = renderAs(role, <EnvironmentDetailPage />, routes(env, over));
  await screen.findByRole('heading', { level: 1, name: 'notes-preview' });
  return view;
}

async function openMenu() {
  await userEvent.click(screen.getByRole('button', { name: 'Actions' }));
  return screen.findByRole('menu');
}
const items = async () =>
  within(await openMenu())
    .getAllByRole('menuitem')
    .map((i) => i.textContent);
const posts = (calls: Call[], method = 'POST') => calls.filter((c) => c.method === method);

describe('S-13 header, banners and tabs', () => {
  it('shows status, target, ref with the short commit, expiry and an honest cost', async () => {
    await show('developer', {
      ...ENV,
      currentCommitSha: '1fb377d280dec0f1e5c20fb789c12a64e1706913',
      cost: null,
    });
    expect(screen.getByText('Ready')).toBeTruthy();
    expect(screen.getByText('sim (simulated)')).toBeTruthy();
    expect(screen.getByText('@ 1fb377d')).toBeTruthy();
    expect(screen.getByText('—')).toBeTruthy();
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
      'Overview',
      'Plans',
      'Resources',
      'Operations',
      'Events',
    ]);
  });

  it('shows the update, deletion and needs-intervention banners with their texts', async () => {
    await show('developer', {
      ...ENV,
      status: 'needs_intervention',
      needsInterventionReason: 'Apply outcome unknown after a lost lease.',
      updateAvailable: true,
      latestCommitSha: 'abc1234def0000000000000000000000000000ff',
      deleteRequestedAt: '2027-01-05T10:00:00.000Z',
      deleteReason: 'ttl',
    });
    const danger = screen.getByRole('alert');
    expect(danger.textContent).toContain('This environment needs intervention');
    expect(danger.textContent).toContain('Apply outcome unknown after a lost lease.');
    expect(screen.getByText('New commit abc1234 available — create a plan to update.')).toBeTruthy();
    expect(screen.getByText('Deletion requested (ttl) — will run after the current operation.')).toBeTruthy();
  });

  it('keeps the tab in the URL', async () => {
    await show('developer');
    await userEvent.click(screen.getByRole('tab', { name: 'Plans' }));
    expect(router.replace).toHaveBeenCalledWith(`/o/acme/environments/${ENV.id}?tab=plans`);
  });

  it('lists plans with a link to S-14, and operations with a link to S-15', async () => {
    const full = makePlan({ environmentId: ENV.id });
    const plan = {
      id: full.id,
      status: full.status,
      statusReason: full.statusReason,
      action: full.action,
      commitSha: full.commitSha,
      planningProfile: full.planningProfile,
      planDigest: full.planDigest,
      cost: full.cost,
      createdAt: full.createdAt,
    };
    setLocation(`/o/acme/environments/${ENV.id}`, '?tab=plans');
    const view = await show('developer', ENV, {
      [`GET ${base}/environments/${ENV.id}/plans`]: { body: page([plan]) },
    });
    const link = await screen.findByRole('link', { name: /^Open plan from/ });
    expect(link.getAttribute('href')).toBe(`/o/acme/environments/${ENV.id}/plans/${plan.id}`);
    view.unmount();
    setLocation(`/o/acme/environments/${ENV.id}`, '?tab=operations');
    await show('developer', ENV, { [`GET ${base}/operations`]: { body: page([DESTROY]) } });
    const op = await screen.findByRole('link', { name: new RegExp(`Destroy ${DESTROY.id}`) });
    expect(op.getAttribute('href')).toBe(`/o/acme/operations/${DESTROY.id}`);
  });

  it('shows the active operation with its phases on Overview', async () => {
    const active = makeOperation({
      id: uuid(902),
      type: 'apply',
      status: 'running',
      phase: 'provision',
      environmentId: ENV.id,
    });
    await show(
      'developer',
      { ...ENV, activeOperationId: active.id },
      { [`GET ${base}/operations/${active.id}`]: { body: active } },
    );
    const list = await screen.findByRole('list', { name: 'Apply phases' });
    expect(within(list).getAllByRole('listitem')[1]?.getAttribute('aria-current')).toBe('step');
  });

  it('shows 404 as not found', async () => {
    renderAs(
      'developer',
      <EnvironmentDetailPage />,
      routes(ENV, {
        [`GET ${base}/environments/${ENV.id}`]: { status: 404, body: errorBody('NOT_FOUND') },
      }),
    );
    expect(await screen.findByText('Not found')).toBeTruthy();
  });
});

describe('S-13 actions by role', () => {
  it('offers a developer New plan, Extend and Delete on an environment she created, and no admin actions', async () => {
    await show('developer');
    expect(await items()).toEqual(['New plan', 'Extend…', 'Delete…']);
  });

  it('hides Delete from a developer on an environment someone else created (AUTHZ c2)', async () => {
    await show('developer', OTHERS);
    expect(await items()).toEqual(['New plan', 'Extend…']);
  });

  it('offers admins and owners Reconcile and Force destroy, and Delete on any environment', async () => {
    await show('admin', OTHERS);
    expect(await items()).toEqual(['New plan', 'Extend…', 'Delete…', 'Reconcile', 'Force destroy…']);
  });

  it('gives a viewer no actions', async () => {
    await show('viewer');
    expect(screen.queryByRole('button', { name: 'Actions' })).toBeNull();
  });

  it('offers only Force destroy on needs_intervention (Delete is refused there by the server)', async () => {
    await show('owner', { ...ENV, status: 'needs_intervention', needsInterventionReason: 'x' });
    expect(await items()).toEqual(['New plan', 'Extend…', 'Reconcile', 'Force destroy…']);
  });
});

describe('S-13 delete', () => {
  it('requires the exact name and then shows "Requested" with a link to the operation', async () => {
    const { calls } = await show('developer', ENV, {
      [`DELETE ${base}/environments/${ENV.id}`]: {
        status: 202,
        body: { environment: { ...ENV, status: 'deleting' }, operation: DESTROY },
      },
    });
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Delete…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete this environment?' });
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
    const confirm = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Delete environment' });
    expect(confirm.disabled).toBe(true);
    const input = within(dialog).getByLabelText('Type the environment name to confirm');
    await userEvent.type(input, 'notes-previe');
    expect(confirm.disabled).toBe(true);
    await userEvent.type(input, 'W');
    expect(confirm.disabled).toBe(true);
    await userEvent.clear(input);
    await userEvent.type(input, 'notes-preview');
    expect(confirm.disabled).toBe(false);
    await userEvent.click(confirm);
    const status = await screen.findByText(/^Requested:/, { selector: 'p' });
    expect(status.textContent).toContain('Requested: Deletion was requested.');
    expect(within(status).getByRole('link', { name: DESTROY.id }).getAttribute('href')).toBe(
      `/o/acme/operations/${DESTROY.id}`,
    );
    expect(posts(calls, 'DELETE')).toHaveLength(1);
    expect(posts(calls, 'DELETE')[0]?.headers.get('idempotency-key')).toBeTruthy();
    // The badge shows what the server said last (no optimistic "Deleted").
    expect(screen.queryByText('Deleted')).toBeNull();
  });

  it('says deletion waits when the server queues it behind the current operation', async () => {
    await show('owner', ENV, {
      [`DELETE ${base}/environments/${ENV.id}`]: { status: 202, body: { environment: ENV, operation: null } },
    });
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Delete…' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(
      within(dialog).getByLabelText('Type the environment name to confirm'),
      'notes-preview',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete environment' }));
    expect((await screen.findByText(/^Requested:/, { selector: 'p' })).textContent).toContain(
      'It runs after the current operation.',
    );
  });

  it('shows a refusal inside the dialog', async () => {
    await show('owner', ENV, {
      [`DELETE ${base}/environments/${ENV.id}`]: {
        status: 409,
        body: errorBody('ENVIRONMENT_STATE_INVALID', 'Use force destroy.'),
      },
    });
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Delete…' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(
      within(dialog).getByLabelText('Type the environment name to confirm'),
      'notes-preview',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete environment' }));
    expect(await within(dialog).findByText('Conflict')).toBeTruthy();
    expect(within(dialog).getByText('Use force destroy.')).toBeTruthy();
  });
});

describe('S-13 force destroy', () => {
  it('requires the name and the checkbox, and sends the name', async () => {
    const { calls } = await show(
      'admin',
      { ...ENV, status: 'needs_intervention', needsInterventionReason: 'x' },
      {
        [`POST ${base}/environments/${ENV.id}/force-destroy`]: {
          status: 202,
          body: { environment: ENV, operation: DESTROY },
        },
      },
    );
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Force destroy…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Force destroy this environment?' });
    const confirm = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Force destroy' });
    await userEvent.type(
      within(dialog).getByLabelText('Type the environment name to confirm'),
      'notes-preview',
    );
    expect(confirm.disabled).toBe(true);
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: 'I understand automation was stopped for a reason' }),
    );
    expect(confirm.disabled).toBe(false);
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: 'I understand automation was stopped for a reason' }),
    );
    expect(confirm.disabled).toBe(true);
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: 'I understand automation was stopped for a reason' }),
    );
    await userEvent.click(confirm);
    expect((await screen.findByText(/^Requested:/, { selector: 'p' })).textContent).toContain(
      'Requested: Force destroy was requested.',
    );
    const post = calls.find((c) => c.path.endsWith('/force-destroy'));
    expect(post?.body).toEqual({ confirmName: 'notes-preview' });
    expect(post?.headers.get('idempotency-key')).toBeTruthy();
  });
});

describe('S-13 extend and reconcile', () => {
  it('extends by 1-72 hours and shows the server refusal inline', async () => {
    let attempts = 0;
    const { calls } = await show('developer', ENV, {
      [`POST ${base}/environments/${ENV.id}/extend`]: () => {
        attempts += 1;
        return attempts === 1
          ? {
              status: 422,
              body: errorBody('TTL_EXTENSION_EXCEEDS_LIMIT', 'At most 3 extensions are allowed.'),
            }
          : { body: ENV };
      },
    });
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Extend…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Extend this environment' });
    const hours = within(dialog).getByLabelText('Hours to add');
    const submit = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Extend' });
    await userEvent.clear(hours);
    await userEvent.type(hours, '73');
    expect(submit.disabled).toBe(true);
    expect(hours.getAttribute('aria-invalid')).toBe('true');
    await userEvent.clear(hours);
    await userEvent.type(hours, '0');
    expect(submit.disabled).toBe(true);
    await userEvent.clear(hours);
    await userEvent.type(hours, '12');
    await userEvent.click(submit);
    expect(await within(dialog).findByText('At most 3 extensions are allowed.')).toBeTruthy();
    await userEvent.click(submit);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(calls.filter((c) => c.path.endsWith('/extend')).map((c) => c.body)).toEqual([
      { hours: 12 },
      { hours: 12 },
    ]);
  });

  it('requests a reconcile and shows "Requested" with the operation link', async () => {
    const op = makeOperation({
      id: uuid(903),
      type: 'reconcile',
      status: 'queued',
      phase: null,
      environmentId: ENV.id,
    });
    await show('owner', ENV, {
      [`POST ${base}/environments/${ENV.id}/reconcile`]: { status: 202, body: { operation: op } },
    });
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Reconcile' }));
    const status = await screen.findByText(/^Requested:/, { selector: 'p' });
    expect(status.textContent).toContain('Requested: Reconcile was requested.');
    expect(within(status).getByRole('link', { name: op.id })).toBeTruthy();
  });

  it('opens a new plan on S-14', async () => {
    const plan = makePlan({ id: uuid(904), environmentId: ENV.id });
    await show('developer', ENV, {
      [`POST ${base}/environments/${ENV.id}/plans`]: { status: 201, body: plan },
    });
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'New plan' }));
    await waitFor(() => {
      expect(router.push).toHaveBeenCalledWith(`/o/acme/environments/${ENV.id}/plans/${plan.id}`);
    });
  });
});

describe('S-13 announcements', () => {
  it('announces a status change of the displayed environment from refetched data, not the first load', async () => {
    let current: EnvironmentDto = { ...ENV, status: 'provisioning' };
    const view = await show('developer', () => current);
    expect(screen.getByTestId('live-region').textContent).toBe('');
    current = { ...ENV, status: 'ready' };
    await act(async () => {
      await view.queryClient.invalidateQueries({ queryKey: ['org'] });
    });
    await waitFor(() => {
      expect(screen.getByTestId('live-region').textContent).toBe('Environment notes-preview is Ready');
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('also raises an alert when the environment fails', async () => {
    let current: EnvironmentDto = { ...ENV, status: 'provisioning' };
    const view = await show('developer', () => current);
    current = { ...ENV, status: 'failed' };
    await act(async () => {
      await view.queryClient.invalidateQueries({ queryKey: ['org'] });
    });
    await waitFor(() => {
      expect(screen.getByTestId('live-region').textContent).toBe('Environment notes-preview is Failed');
    });
    expect(screen.getByRole('alert').textContent).toBe('Environment notes-preview is Failed');
  });
});
