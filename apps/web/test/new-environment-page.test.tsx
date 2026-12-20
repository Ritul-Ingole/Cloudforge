import type { SpecRevisionDto } from '@cloudforge/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import NewEnvironmentPage from '../src/app/o/[orgSlug]/environments/new/page';
import { resetNavigation, router, setLocation } from './navigation-mock';
import {
  REAL_DUPLICATE_NAME,
  REAL_REJECTED_ERROR,
  REJECTED_PLAN_ID,
  makePlan,
  makePlanEnvironment,
} from './plans-fixtures';
import { PROJECT_ID, REPO_ID, base, makeProject, makeSpec, page, uuid } from './projects-fixtures';
import { renderAs } from './settings-fixtures';
import { deferred, errorBody } from './test-utils';
import type { Call } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

const SPEC = makeSpec(1, { name: 'notes-spec', latestRevision: 2 });
const YAML = `apiVersion: cloudforge.dev/v1
kind: EnvironmentSpec
metadata:
  name: notes
spec:
  target: sim
  ttl:
    hours: 24
  planningProfile: balanced
  components:
    - name: web
      type: container-service
      image: nginx:1.27
      port: 3000
`;
const revision = (n: number, contentYaml: string): SpecRevisionDto => ({
  id: uuid(600 + n),
  specId: SPEC.id,
  revision: n,
  source: 'manual',
  contentYaml,
  specDigest: 'd',
  warnings: [],
  createdBy: { kind: 'user', id: uuid(3), displayName: 'carol' },
  createdAt: '2027-01-05T10:00:00.000Z',
});

beforeEach(() => {
  resetNavigation();
  setLocation('/o/acme/environments/new', `?projectId=${PROJECT_ID}&specId=${SPEC.id}`);
});

const ENV = makePlanEnvironment({ id: uuid(777), name: 'my-env' });
const PLAN = makePlan({ id: uuid(778), environmentId: ENV.id });

function routes(over: Record<string, unknown> = {}) {
  return {
    [`GET ${base}/projects`]: { body: page([makeProject()]) },
    [`GET ${base}/projects/${PROJECT_ID}/specs`]: { body: page([SPEC]) },
    [`GET ${base}/specs/${SPEC.id}/revisions`]: {
      body: page([revision(2, YAML), revision(1, YAML.replace('hours: 24', 'hours: 8'))]),
    },
    [`GET ${base}/repositories/${REPO_ID}/refs`]: {
      body: page([
        {
          type: 'branch',
          name: 'main',
          commitSha: '1fb377d280dec0f1e5c20fb789c12a64e1706913',
          pullRequestNumber: null,
          title: null,
        },
      ]),
    },
    [`POST ${base}/environments`]: { status: 201, body: ENV },
    [`POST ${base}/environments/${ENV.id}/plans`]: { status: 201, body: PLAN },
    ...over,
  } as never;
}

async function ready(role: Parameters<typeof renderAs>[0] = 'developer', over: Record<string, unknown> = {}) {
  const view = renderAs(role, <NewEnvironmentPage />, routes(over));
  await waitFor(() => {
    expect(screen.getByLabelText<HTMLSelectElement>('Choose a branch').value).toBe('main');
  });
  return view;
}

const submit = () =>
  screen.getByRole<HTMLButtonElement>('button', {
    name: /Create environment|Creating…|Retry creating the plan/,
  });
const posts = (calls: Call[], suffix: string) =>
  calls.filter((c) => c.method === 'POST' && c.path.endsWith(suffix));

describe('S-12 the form', () => {
  it('preselects the project and spec from the URL and shows the target and TTL of the revision', async () => {
    await ready();
    expect(screen.getByLabelText<HTMLSelectElement>('Project').value).toBe(PROJECT_ID);
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLSelectElement>('Spec').value).toBe(SPEC.id);
    });
    expect(await screen.findByText(/Target/)).toBeTruthy();
    expect(screen.getByText('sim')).toBeTruthy();
    expect(screen.getByText(/time to live 24 h/)).toBeTruthy();
    expect(screen.getByLabelText<HTMLSelectElement>('Revision').value).toBe('2');
  });

  it('changes the target and TTL shown when another revision is chosen', async () => {
    await ready();
    await screen.findByText(/time to live 24 h/);
    await userEvent.selectOptions(screen.getByLabelText('Revision'), '1');
    expect(await screen.findByText(/time to live 8 h/)).toBeTruthy();
  });

  it('defaults the profile from the spec and explains each profile', async () => {
    await ready();
    await screen.findByText(/time to live/);
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /Balanced/ }).checked).toBe(true);
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /Minimal cost/ }).checked).toBe(false);
    expect(screen.getByText('The smallest sizes that satisfy the spec.')).toBeTruthy();
    expect(screen.getByText('(from the spec)')).toBeTruthy();
    expect(
      screen
        .getByRole<HTMLInputElement>('checkbox', { name: 'Prepare automatically' })
        .getAttribute('aria-checked'),
    ).toBe('true');
  });

  it('validates the name live, in words, and keeps the button usable', async () => {
    await ready();
    const name = screen.getByLabelText('Name');
    await userEvent.type(name, 'Bad_Name');
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText(/Use 2 to 32 lowercase letters/)).toBeTruthy();
    expect(name.getAttribute('aria-describedby')).toBeTruthy();
    await userEvent.clear(name);
    await userEvent.type(name, 'ok-name');
    expect(name.getAttribute('aria-invalid')).toBe('false');
  });

  it('shows empty-state copy when there are no projects or no specs', async () => {
    setLocation('/o/acme/environments/new');
    const none = renderAs(
      'developer',
      <NewEnvironmentPage />,
      routes({ [`GET ${base}/projects`]: { body: page([]) } }),
    );
    expect(await screen.findByText(/There are no projects yet/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Create a project first' }).getAttribute('href')).toBe(
      '/o/acme/projects/new',
    );
    none.unmount();
    setLocation('/o/acme/environments/new', `?projectId=${PROJECT_ID}`);
    renderAs(
      'developer',
      <NewEnvironmentPage />,
      routes({ [`GET ${base}/projects/${PROJECT_ID}/specs`]: { body: page([]) } }),
    );
    expect(await screen.findByText(/This project has no specs yet/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Create one from an analysis' }).getAttribute('href')).toBe(
      `/o/acme/projects/${PROJECT_ID}?tab=specs`,
    );
  });

  it('is forbidden for a viewer', async () => {
    renderAs('viewer', <NewEnvironmentPage />, routes());
    expect(await screen.findByText('Access denied')).toBeTruthy();
    expect(screen.queryByLabelText('Name')).toBeNull();
  });

  it('keeps a commit ref to 40 hex characters', async () => {
    const { calls } = await ready();
    await userEvent.click(screen.getByRole('radio', { name: 'Commit' }));
    await userEvent.type(screen.getByLabelText('Name'), 'my-env');
    await userEvent.type(screen.getByLabelText('Commit SHA (40 characters)'), 'abc');
    await userEvent.click(submit());
    expect(posts(calls, '/environments')).toHaveLength(0);
  });
});

describe('S-12 submit', () => {
  async function fill(name = 'my-env') {
    await screen.findByText(/time to live/);
    await userEvent.type(screen.getByLabelText('Name'), name);
  }

  it('creates the environment, then the plan with the chosen revision and profile, then opens S-14', async () => {
    const { calls } = await ready();
    await fill();
    await userEvent.click(screen.getByRole('radio', { name: /Minimal cost/ }));
    await userEvent.click(submit());
    await waitFor(() => {
      expect(router.push).toHaveBeenCalledWith(`/o/acme/environments/${ENV.id}/plans/${PLAN.id}`);
    });
    expect(posts(calls, '/environments')[0]?.body).toEqual({
      projectId: PROJECT_ID,
      name: 'my-env',
      specId: SPEC.id,
      specRevision: 2,
      ref: { type: 'branch', name: 'main' },
    });
    expect(posts(calls, '/plans')[0]?.body).toEqual({
      specRevisionId: revision(2, YAML).id,
      planningProfile: 'minimal-cost',
      prepare: true,
    });
    expect(calls.findIndex((c) => c.path.endsWith('/environments') && c.method === 'POST')).toBeLessThan(
      calls.findIndex((c) => c.path.endsWith('/plans') && c.method === 'POST'),
    );
  });

  it('sends prepare false when "Prepare automatically" is off', async () => {
    const { calls } = await ready();
    await fill();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Prepare automatically' }));
    await userEvent.click(submit());
    await waitFor(() => {
      expect(posts(calls, '/plans')).toHaveLength(1);
    });
    expect((posts(calls, '/plans')[0]?.body as { prepare: boolean }).prepare).toBe(false);
  });

  it('blocks a double submit', async () => {
    const reply = deferred<{ status: number; body: unknown }>();
    const { calls } = await ready('developer', { [`POST ${base}/environments`]: () => reply.promise });
    await fill();
    await userEvent.click(submit());
    expect(submit().disabled).toBe(true);
    expect(submit().textContent).toBe('Creating…');
    await userEvent.click(submit());
    expect(posts(calls, '/environments')).toHaveLength(1);
    reply.resolve({ status: 201, body: ENV });
  });

  it('shows a name that is already taken on the name field, using the real 409 answer', async () => {
    await ready('developer', { [`POST ${base}/environments`]: { status: 409, body: REAL_DUPLICATE_NAME } });
    await fill();
    await userEvent.click(submit());
    expect(
      await screen.findByText('An environment with this name already exists. Choose another name.'),
    ).toBeTruthy();
    expect(screen.getByLabelText('Name').getAttribute('aria-describedby')).toMatch(/name-help/);
    expect(router.push).not.toHaveBeenCalled();
    expect(submit().disabled).toBe(false);
  });

  it('shows a quota error inline', async () => {
    await ready('developer', {
      [`POST ${base}/environments`]: {
        status: 409,
        body: errorBody('QUOTA_EXCEEDED', 'At most 20 active simulated environments.'),
      },
    });
    await fill();
    await userEvent.click(submit());
    expect((await screen.findByRole('alert')).textContent).toContain(
      'The organization quota is reached: At most 20 active simulated environments.',
    );
  });

  it('reuses the created environment when the plan fails and the user retries', async () => {
    let planCalls = 0;
    const { calls } = await ready('developer', {
      [`POST ${base}/environments/${ENV.id}/plans`]: () => {
        planCalls += 1;
        return planCalls === 1 ? { status: 500, body: errorBody('INTERNAL') } : { status: 201, body: PLAN };
      },
    });
    await fill();
    await userEvent.click(submit());
    expect(
      await screen.findByText(
        (_, el) =>
          el?.tagName === 'P' &&
          /The environment my-env was created\. Trying again will only create the plan\./.test(
            el.textContent,
          ),
      ),
    ).toBeTruthy();
    expect(submit().textContent).toBe('Retry creating the plan');
    expect(screen.getByLabelText('Name').hasAttribute('disabled')).toBe(true);
    await userEvent.click(submit());
    await waitFor(() => {
      expect(router.push).toHaveBeenCalledWith(`/o/acme/environments/${ENV.id}/plans/${PLAN.id}`);
    });
    expect(posts(calls, '/environments')).toHaveLength(1);
    expect(posts(calls, '/plans')).toHaveLength(2);
  });

  it('opens the stored rejected plan when createPlan answers 422 plan.rejected (real answer)', async () => {
    await ready('developer', {
      [`POST ${base}/environments/${ENV.id}/plans`]: { status: 422, body: REAL_REJECTED_ERROR },
    });
    await fill();
    await userEvent.click(submit());
    await waitFor(() => {
      expect(router.push).toHaveBeenCalledWith(`/o/acme/environments/${ENV.id}/plans/${REJECTED_PLAN_ID}`);
    });
  });

  it('does not submit an incomplete form', async () => {
    const { calls } = await ready();
    await screen.findByText(/time to live/);
    await userEvent.click(submit());
    expect(posts(calls, '/environments')).toHaveLength(0);
    expect(screen.getByText('Enter a name.')).toBeTruthy();
    expect(within(document.body).queryByRole('alert')).toBeNull();
  });
});
