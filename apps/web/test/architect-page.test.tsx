import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ArchitectPage from '../src/app/o/[orgSlug]/projects/[projectId]/architect/page';
import {
  PROPOSAL_ID,
  SPEC,
  YAML,
  architectRoutes,
  makeProposal,
  makeRevision,
  metaWith,
  usage,
} from './architect-fixtures';
import { resetNavigation, router, setLocation, setParams } from './navigation-mock';
import { ANALYSIS_ID, PROJECT_ID, base, uuid } from './projects-fixtures';
import { renderAs } from './settings-fixtures';
import { deferred, errorBody } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

const ARCHITECT = `/o/acme/projects/${PROJECT_ID}/architect`;
const SPECS_TAB = `/o/acme/projects/${PROJECT_ID}?tab=specs`;
const POST = `POST ${base}/ai/architect-proposals`;
const GET_PROPOSAL = `GET ${base}/ai/architect-proposals/${PROPOSAL_ID}`;

beforeEach(() => {
  resetNavigation();
  setParams({ projectId: PROJECT_ID });
  setLocation(ARCHITECT);
});

const prompt = () => screen.getByLabelText('Describe the environment');
const generate = () => screen.getByRole('button', { name: /Generate/ });

describe('S-10 access', () => {
  it('explains the manual editor when the deployment has AI disabled, and asks for no AI data', async () => {
    const { calls } = renderAs(
      'developer',
      <ArchitectPage />,
      architectRoutes({ 'GET /v1/meta': { body: metaWith('disabled') } }),
    );
    expect(await screen.findByText('The AI Architect is not available')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to the Specs tab' }).getAttribute('href')).toBe(SPECS_TAB);
    expect(screen.queryByLabelText('Describe the environment')).toBeNull();
    expect(calls.some((c) => c.path.includes('/ai/'))).toBe(false);
  });

  it('shows the same explanation when only this organization has AI turned off', async () => {
    renderAs(
      'developer',
      <ArchitectPage />,
      architectRoutes({ [`GET ${base}/ai/usage`]: { status: 403, body: errorBody('AI_DISABLED') } }),
    );
    expect(await screen.findByText('The AI Architect is not available')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to the Specs tab' }).getAttribute('href')).toBe(SPECS_TAB);
  });

  it('explains the missing ai.use permission to a viewer', async () => {
    const { calls } = renderAs('viewer', <ArchitectPage />, architectRoutes());
    expect(await screen.findByText('The AI Architect is not available')).toBeTruthy();
    expect(screen.getByText(/needs the ai\.use permission/)).toBeTruthy();
    expect(calls).toHaveLength(1); // only the session
  });

  it('shows the draft banner and the usage line', async () => {
    renderAs('developer', <ArchitectPage />, architectRoutes());
    expect(await screen.findByRole('heading', { name: 'AI Architect' })).toBeTruthy();
    expect(
      screen.getByText(
        'AI proposals are drafts. Nothing is deployed until you save a spec, create a plan and approve it.',
      ),
    ).toBeTruthy();
    expect(await screen.findByText('3 of 20 requests this hour')).toBeTruthy();
  });
});

describe('S-10 prompt form', () => {
  it('counts characters without a maxLength, and disables Generate for an empty or blank prompt', async () => {
    renderAs('developer', <ArchitectPage />, architectRoutes());
    await screen.findByRole('heading', { name: 'AI Architect' });
    expect(screen.getByText('0/4000')).toBeTruthy();
    expect(prompt().hasAttribute('maxlength')).toBe(false);
    expect((generate() as HTMLButtonElement).disabled).toBe(true);
    await userEvent.type(prompt(), '   ');
    expect(screen.getByText('3/4000')).toBeTruthy();
    expect((generate() as HTMLButtonElement).disabled).toBe(true);
    await userEvent.type(prompt(), 'a web app');
    expect((generate() as HTMLButtonElement).disabled).toBe(false);
  });

  it('disables Generate over 4,000 characters and says why', async () => {
    renderAs('developer', <ArchitectPage />, architectRoutes());
    await screen.findByRole('heading', { name: 'AI Architect' });
    fireEvent.change(prompt(), { target: { value: 'a'.repeat(4001) } });
    expect(screen.getByText(/4001\/4000/)).toBeTruthy();
    expect(prompt().getAttribute('aria-invalid')).toBe('true');
    expect((generate() as HTMLButtonElement).disabled).toBe(true);
  });

  it('sends the trimmed prompt with the latest analysis and puts the proposal in the URL', async () => {
    const proposal = makeProposal();
    const { calls } = renderAs(
      'developer',
      <ArchitectPage />,
      architectRoutes({ [POST]: { status: 201, body: proposal } }),
    );
    await screen.findByRole('heading', { name: 'AI Architect' });
    await userEvent.type(prompt(), '  web frontend and api  ');
    await userEvent.click(generate());
    await waitFor(() => {
      expect(router.replace).toHaveBeenCalledWith(
        `${ARCHITECT}?proposal=${PROPOSAL_ID}&analysis=${ANALYSIS_ID}`,
        { scroll: false },
      );
    });
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.body).toEqual({
      projectId: PROJECT_ID,
      prompt: 'web frontend and api',
      analysisId: ANALYSIS_ID,
    });
  });

  it('leaves the analysis out of the request and the URL when its box is unchecked', async () => {
    const { calls } = renderAs(
      'developer',
      <ArchitectPage />,
      architectRoutes({ [POST]: { status: 201, body: makeProposal() } }),
    );
    await screen.findByRole('heading', { name: 'AI Architect' });
    await userEvent.click(
      await screen.findByRole('checkbox', { name: 'Use the latest analysis of this project' }),
    );
    await userEvent.type(prompt(), 'a web app');
    await userEvent.click(generate());
    await waitFor(() => {
      expect(router.replace).toHaveBeenCalledWith(`${ARCHITECT}?proposal=${PROPOSAL_ID}`, { scroll: false });
    });
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      projectId: PROJECT_ID,
      prompt: 'a web app',
    });
  });

  it('sends the chosen base spec revision', async () => {
    const { calls } = renderAs(
      'developer',
      <ArchitectPage />,
      architectRoutes({ [POST]: { status: 201, body: makeProposal() } }),
    );
    await screen.findByRole('heading', { name: 'AI Architect' });
    await userEvent.selectOptions(await screen.findByLabelText('Base spec'), SPEC.id);
    const revision = await screen.findByLabelText('Revision');
    await userEvent.selectOptions(revision, '1');
    await userEvent.type(prompt(), 'change the api');
    await userEvent.click(generate());
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'POST')).toBe(true);
    });
    expect(calls.find((c) => c.method === 'POST')?.body).toMatchObject({ baseSpecRevisionId: uuid(701) });
  });

  it('shows a generating status, disables Generate, and aborts the request when the page closes', async () => {
    const held = deferred<{ status: number; body: unknown }>();
    const { calls, unmount } = renderAs(
      'developer',
      <ArchitectPage />,
      architectRoutes({ [POST]: () => held.promise }),
    );
    await screen.findByRole('heading', { name: 'AI Architect' });
    await userEvent.type(prompt(), 'a web app');
    await userEvent.click(generate());
    expect((await screen.findAllByText('Generating a proposal…')).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Generating…' })).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Generating…' }).disabled).toBe(true);
    const signal = calls.find((c) => c.method === 'POST')?.signal ?? null;
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);
    held.resolve({ status: 201, body: makeProposal() });
  });
});

describe('S-10 errors', () => {
  async function submitWith(reply: unknown) {
    renderAs('developer', <ArchitectPage />, architectRoutes({ [POST]: reply }));
    await screen.findByRole('heading', { name: 'AI Architect' });
    await userEvent.type(prompt(), 'a web app');
    await userEvent.click(generate());
  }

  it('shows the retry time for AI_BUDGET_EXCEEDED', async () => {
    await submitWith({
      status: 429,
      body: {
        error: {
          ...errorBody('AI_BUDGET_EXCEEDED').error,
          details: [{ code: 'requests_per_hour', message: 'x', meta: { retryAfterSeconds: 720 } }],
        },
      },
    });
    expect(await screen.findByText('The AI budget is used up')).toBeTruthy();
    expect(screen.getByText(/You can try again in about 12 minutes\./)).toBeTruthy();
  });

  it('shows the request ID and the manual editor link for AI_OUTPUT_INVALID', async () => {
    await submitWith({ status: 502, body: errorBody('AI_OUTPUT_INVALID') });
    expect(await screen.findByText('The model did not give a usable proposal')).toBeTruthy();
    expect(screen.getByText('0193f6a2-7c1e-7b11-9d7e-aaaaaaaaaaaa')).toBeTruthy();
    expect(
      screen.getByRole('link', { name: 'Write the spec in the manual editor' }).getAttribute('href'),
    ).toBe(SPECS_TAB);
  });

  it('reports a prompt that is too large for the server', async () => {
    await submitWith({ status: 413, body: errorBody('AI_INPUT_TOO_LARGE') });
    expect(await screen.findByText('The request is too large')).toBeTruthy();
  });

  it('reports an unavailable provider', async () => {
    await submitWith({ status: 503, body: errorBody('AI_PROVIDER_UNAVAILABLE') });
    expect(await screen.findByText('The AI provider is not available')).toBeTruthy();
  });
});

describe('S-10 proposal in the URL', () => {
  const open = (search: string) => {
    setLocation(ARCHITECT, search);
  };

  it('loads the proposal with getArchitectProposal and links evidence to the analysis in the URL', async () => {
    open(`?proposal=${PROPOSAL_ID}&analysis=${ANALYSIS_ID}`);
    renderAs('developer', <ArchitectPage />, architectRoutes({ [GET_PROPOSAL]: { body: makeProposal() } }));
    expect(await screen.findByRole('heading', { name: 'Proposal' })).toBeTruthy();
    const chip = screen.getByRole('link', { name: 'Evidence E2' });
    expect(chip.getAttribute('href')).toBe(
      `/o/acme/projects/${PROJECT_ID}/analyses/${ANALYSIS_ID}#evidence-E2`,
    );
  });

  it('shows plain-text chips and a one-line note when the URL has no analysis', async () => {
    open(`?proposal=${PROPOSAL_ID}`);
    renderAs('developer', <ArchitectPage />, architectRoutes({ [GET_PROPOSAL]: { body: makeProposal() } }));
    await screen.findByRole('heading', { name: 'Proposal' });
    expect(screen.queryByRole('link', { name: /Evidence/ })).toBeNull();
    expect(screen.getByText('E2')).toBeTruthy();
    expect(screen.getByText(/Evidence links need the analysis this proposal used/)).toBeTruthy();
  });

  it.each([
    ['an unknown or expired proposal (404)', { status: 404, body: errorBody('NOT_FOUND') }],
    ['a proposal of another project', { body: makeProposal({ projectId: uuid(555) }) }],
  ])('shows "not found or expired" for %s', async (_label, reply) => {
    open(`?proposal=${PROPOSAL_ID}`);
    renderAs('developer', <ArchitectPage />, architectRoutes({ [GET_PROPOSAL]: reply }));
    expect(await screen.findByText('Proposal not found or expired')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Proposal' })).toBeNull();
  });

  it('shows "not found or expired" for an id that is not a UUID, without a request', async () => {
    open('?proposal=not-an-id');
    const { calls } = renderAs('developer', <ArchitectPage />, architectRoutes());
    expect(await screen.findByText('Proposal not found or expired')).toBeTruthy();
    expect(calls.some((c) => c.path.includes('architect-proposals'))).toBe(false);
  });

  it('removes the parameters when the proposal is discarded', async () => {
    open(`?proposal=${PROPOSAL_ID}&analysis=${ANALYSIS_ID}`);
    renderAs('developer', <ArchitectPage />, architectRoutes({ [GET_PROPOSAL]: { body: makeProposal() } }));
    await screen.findByRole('heading', { name: 'Proposal' });
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(router.replace).toHaveBeenCalledWith(ARCHITECT);
  });
});

describe('S-10 open in editor', () => {
  const withProposal = (over: Record<string, unknown> = {}) => {
    setLocation(ARCHITECT, `?proposal=${PROPOSAL_ID}&analysis=${ANALYSIS_ID}`);
    return architectRoutes({ [GET_PROPOSAL]: { body: makeProposal() }, ...over });
  };
  const openButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Open in editor' });

  it('creates a new spec with aiProposalId after the name is a valid DNS label, then opens S-09', async () => {
    const { calls } = renderAs(
      'developer',
      <ArchitectPage />,
      withProposal({
        [`POST ${base}/projects/${PROJECT_ID}/specs`]: {
          status: 201,
          body: { spec: { ...SPEC, id: uuid(850) }, revision: makeRevision(uuid(850), 1) },
        },
      }),
    );
    await screen.findByRole('heading', { name: 'Proposal' });
    expect(openButton().disabled).toBe(true);
    await userEvent.type(screen.getByLabelText('Name of the new spec'), 'Bad Name!');
    expect(openButton().disabled).toBe(true);
    expect(screen.getByLabelText('Name of the new spec').getAttribute('aria-invalid')).toBe('true');
    await userEvent.clear(screen.getByLabelText('Name of the new spec'));
    await userEvent.type(screen.getByLabelText('Name of the new spec'), 'notes-ai');
    expect(openButton().disabled).toBe(false);
    await userEvent.click(openButton());
    await waitFor(() => {
      expect(router.push).toHaveBeenCalledWith(`/o/acme/projects/${PROJECT_ID}/specs/${uuid(850)}`);
    });
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      name: 'notes-ai',
      aiProposalId: PROPOSAL_ID,
    });
  });

  it('creates a revision with the latest revision read at click time, not the one in the list', async () => {
    const { calls } = renderAs(
      'developer',
      <ArchitectPage />,
      withProposal({
        [`GET ${base}/specs/${SPEC.id}`]: { body: { ...SPEC, latestRevision: 3 } },
        [`POST ${base}/specs/${SPEC.id}/revisions`]: { status: 201, body: makeRevision(SPEC.id, 4) },
      }),
    );
    await screen.findByRole('heading', { name: 'Proposal' });
    await userEvent.selectOptions(await screen.findByLabelText('Base spec'), SPEC.id);
    await screen.findByLabelText('Revision');
    await waitFor(() => {
      expect(openButton().disabled).toBe(false);
    });
    await userEvent.click(openButton());
    await waitFor(() => {
      expect(router.push).toHaveBeenCalledWith(`/o/acme/projects/${PROJECT_ID}/specs/${SPEC.id}`);
    });
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.body).toEqual({ baseRevision: 3, contentYaml: YAML, aiProposalId: PROPOSAL_ID });
    expect(calls.findIndex((c) => c.path.endsWith(`/specs/${SPEC.id}`) && c.method === 'GET')).toBeLessThan(
      calls.indexOf(post as never),
    );
  });

  it('explains what is left out when the base revision is not the latest', async () => {
    renderAs(
      'developer',
      <ArchitectPage />,
      withProposal({
        [`GET ${base}/projects/${PROJECT_ID}/specs`]: {
          body: { items: [{ ...SPEC, latestRevision: 4 }], nextCursor: null },
        },
      }),
    );
    await screen.findByRole('heading', { name: 'Proposal' });
    await userEvent.selectOptions(await screen.findByLabelText('Base spec'), SPEC.id);
    await userEvent.selectOptions(await screen.findByLabelText('Revision'), '1');
    expect(
      screen.getByText(
        'This creates revision 5 from a proposal based on revision 1. Changes in 2 to 4 are not included.',
      ),
    ).toBeTruthy();
  });

  it('shows a 409 inline and stays on the page', async () => {
    renderAs(
      'developer',
      <ArchitectPage />,
      withProposal({
        [`GET ${base}/specs/${SPEC.id}`]: { body: SPEC },
        [`POST ${base}/specs/${SPEC.id}/revisions`]: { status: 409, body: errorBody('VERSION_CONFLICT') },
      }),
    );
    await screen.findByRole('heading', { name: 'Proposal' });
    await userEvent.selectOptions(await screen.findByLabelText('Base spec'), SPEC.id);
    await screen.findByLabelText('Revision');
    await userEvent.click(openButton());
    expect(await screen.findByText('The spec could not be saved')).toBeTruthy();
    expect(screen.getByText(/newer revision/)).toBeTruthy();
    expect(router.push).not.toHaveBeenCalled();
  });

  it('disables Open in editor when the proposal has no spec', async () => {
    renderAs(
      'developer',
      <ArchitectPage />,
      withProposal({ [GET_PROPOSAL]: { body: makeProposal({ status: 'invalid', specYaml: null }) } }),
    );
    await screen.findByRole('heading', { name: 'Proposal' });
    await userEvent.type(screen.getByLabelText('Name of the new spec'), 'notes-ai');
    expect(openButton().disabled).toBe(true);
    expect(screen.getByText('This proposal has no spec to open in the editor.')).toBeTruthy();
  });
});

describe('S-10 usage', () => {
  it('refreshes the usage line after a proposal', async () => {
    let requests = 3;
    renderAs(
      'developer',
      <ArchitectPage />,
      architectRoutes({
        [`GET ${base}/ai/usage`]: () => ({ body: usage(requests) }),
        [POST]: () => {
          requests = 4;
          return { status: 201, body: makeProposal() };
        },
      }),
    );
    expect(await screen.findByText('3 of 20 requests this hour')).toBeTruthy();
    await userEvent.type(prompt(), 'a web app');
    await userEvent.click(generate());
    expect(await screen.findByText('4 of 20 requests this hour')).toBeTruthy();
  });
});
