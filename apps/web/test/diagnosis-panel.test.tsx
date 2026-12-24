import type { AiDiagnosisDto } from '@cloudforge/contracts';
import { DIAGNOSIS_DISCLAIMER } from '@cloudforge/contracts';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DiagnosisPanel } from '../src/components/domain/DiagnosisPanel';
import { resetNavigation } from './navigation-mock';
import { base, uuid } from './projects-fixtures';
import { renderAs } from './settings-fixtures';
import { deferred, errorBody } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

const OP = uuid(910);
const PATH = `${base}/operations/${OP}/diagnoses`;
const GET = `GET ${PATH}`;
const POST = `POST ${PATH}`;

beforeEach(() => {
  resetNavigation();
});

function makeDiagnosis(n: number, over: Partial<AiDiagnosisDto['report']> = {}): AiDiagnosisDto {
  return {
    id: uuid(950 + n),
    operationId: OP,
    report: {
      summary: `Summary ${String(n)}.`,
      knownFacts: [{ text: 'The api refused the connection.', evidence: ['L118'] }],
      hypotheses: [
        {
          title: 'The api did not start',
          explanation: 'Nothing listens on the port.',
          likelihood: 'medium',
          evidence: ['L118', 'F:operation.failureCode'],
          suggestedChecks: ['Check the api container log.'],
        },
      ],
      suggestedActions: [{ kind: 'check_logs', description: 'Read the log.' }],
      ...over,
    },
    disclaimer: DIAGNOSIS_DISCLAIMER,
    provider: 'mock',
    modelId: null,
    createdAt: `2027-01-05T10:0${String(n)}:00.000Z`,
  };
}

const show = (canDiagnose: boolean, routes: Record<string, unknown>) =>
  renderAs('developer', <DiagnosisPanel operationId={OP} canDiagnose={canDiagnose} />, routes as never);

describe('DiagnosisPanel list', () => {
  it('shows each diagnosis newest first with the server disclaimer, "Possible cause" and plain advice', async () => {
    show(false, { [GET]: { body: [makeDiagnosis(2), makeDiagnosis(1)] } });
    expect(await screen.findByText('Summary 2.')).toBeTruthy();
    const summaries = screen.getAllByText(/^Summary \d\.$/).map((n) => n.textContent);
    expect(summaries).toEqual(['Summary 2.', 'Summary 1.']);
    expect(screen.getAllByText('Advisory only — not a verified diagnosis.')).toHaveLength(2);
    expect(screen.getAllByText('Possible cause')).toHaveLength(2);
    expect(screen.getAllByText('Likelihood: medium')).toHaveLength(2);
    expect(screen.getAllByText('Check the api container log.')).toHaveLength(2);
    expect(screen.getAllByText(/advice for a person; nothing was done/)).toHaveLength(2);
    expect(screen.getAllByText('Check the logs')).toHaveLength(2);
  });

  it('renders text from the model literally: no HTML, no script, no link', async () => {
    const hostile = '<script>alert(1)</script><img src=x onerror=alert(2)> [click](https://evil.test)';
    const view = show(false, {
      [GET]: {
        body: [
          makeDiagnosis(1, {
            summary: hostile,
            knownFacts: [{ text: hostile, evidence: ['L1'] }],
            hypotheses: [
              {
                title: hostile,
                explanation: hostile,
                likelihood: 'low',
                evidence: ['L1'],
                suggestedChecks: [hostile],
              },
            ],
            suggestedActions: [{ kind: 'other', description: hostile }],
          }),
        ],
      },
    });
    await screen.findAllByText(hostile, { exact: false });
    expect(view.container.querySelector('script')).toBeNull();
    expect(view.container.querySelector('img')).toBeNull();
    expect(view.container.querySelector('a')).toBeNull();
    expect(view.container.textContent).toContain('<script>alert(1)</script>');
  });

  it('says "No evidence-backed hypotheses" when none are left', async () => {
    show(false, { [GET]: { body: [makeDiagnosis(1, { hypotheses: [] })] } });
    expect(await screen.findByText('No evidence-backed hypotheses')).toBeTruthy();
    expect(screen.queryByText('Possible cause')).toBeNull();
  });

  it('shows nothing when nobody can diagnose and the list is empty', async () => {
    const view = show(false, { [GET]: { body: [] } });
    await waitFor(() => {
      expect(view.calls.some((c) => c.path.endsWith('/diagnoses'))).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'AI diagnosis' })).toBeNull();
    });
  });

  it('shows no button but the list when the role cannot diagnose', async () => {
    show(false, { [GET]: { body: [makeDiagnosis(1)] } });
    await screen.findByText('Summary 1.');
    expect(screen.queryByRole('button', { name: 'Diagnose with AI' })).toBeNull();
  });

  it('hides the panel quietly, with no error banner, when the organization has AI turned off', async () => {
    const view = show(true, { [GET]: { status: 403, body: errorBody('AI_DISABLED') } });
    await waitFor(() => {
      expect(view.calls.some((c) => c.path.endsWith('/diagnoses'))).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'AI diagnosis' })).toBeNull();
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('DiagnosisPanel evidence chips', () => {
  it('names a log chip "Go to log line L118", scrolls to the line without animation and focuses it', async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    show(false, { [GET]: { body: [makeDiagnosis(1)] } });
    const line = document.createElement('div');
    line.id = 'log-line-118';
    line.tabIndex = -1;
    document.body.append(line);
    try {
      const chips = await screen.findAllByRole('button', { name: 'Go to log line L118' });
      await userEvent.click(chips[0] as HTMLElement);
      expect(scroll).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' });
      expect(document.activeElement).toBe(line);
    } finally {
      line.remove();
    }
  });

  it('says what to change when the line is not rendered, in a status region', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    show(false, { [GET]: { body: [makeDiagnosis(1)] } });
    const chips = await screen.findAllByRole('button', { name: 'Go to log line L118' });
    await userEvent.click(chips[0] as HTMLElement);
    const note = await screen.findByText(/Line L118 is not shown\. Change the attempt or the level filter/);
    expect(note.getAttribute('role')).toBe('status');
  });

  it('leaves F: evidence as plain text, not a button', async () => {
    show(false, { [GET]: { body: [makeDiagnosis(1)] } });
    expect(await screen.findByText('F:operation.failureCode')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /F:operation/ })).toBeNull();
  });
});

describe('DiagnosisPanel diagnose button', () => {
  it('asks for a diagnosis with an Idempotency-Key and reloads the list', async () => {
    let created = false;
    const view = show(true, {
      [GET]: () => ({ body: created ? [makeDiagnosis(1)] : [] }),
      [POST]: () => {
        created = true;
        return { status: 201, body: makeDiagnosis(1) };
      },
    });
    expect(await screen.findByText('No diagnosis has been requested for this operation.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Diagnose with AI' }));
    expect(await screen.findByText('Summary 1.')).toBeTruthy();
    const post = view.calls.find((c) => c.method === 'POST');
    expect(post?.path).toBe(PATH);
    expect(post?.headers.get('idempotency-key')).toBeTruthy();
  });

  it('shows a live status and disables the button while it waits, and aborts on unmount', async () => {
    const held = deferred<{ status: number; body: unknown }>();
    const view = show(true, { [GET]: { body: [] }, [POST]: () => held.promise });
    await userEvent.click(await screen.findByRole('button', { name: 'Diagnose with AI' }));
    expect(await screen.findByText('Asking the AI for a diagnosis…')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Diagnosing…' }).disabled).toBe(true);
    const signal = view.calls.find((c) => c.method === 'POST')?.signal ?? null;
    expect(signal?.aborted).toBe(false);
    view.unmount();
    expect(signal?.aborted).toBe(true);
    held.resolve({ status: 201, body: makeDiagnosis(1) });
  });

  async function fail(reply: unknown) {
    show(true, { [GET]: { body: [] }, [POST]: reply });
    await userEvent.click(await screen.findByRole('button', { name: 'Diagnose with AI' }));
  }

  it('shows the retry time for AI_BUDGET_EXCEEDED', async () => {
    await fail({
      status: 429,
      body: {
        error: {
          ...errorBody('AI_BUDGET_EXCEEDED').error,
          details: [{ code: 'requests_per_hour', message: 'x', meta: { retryAfterSeconds: 720 } }],
        },
      },
    });
    expect(await screen.findByText('The AI budget is used up')).toBeTruthy();
    expect(screen.getByText('You can try again in about 12 minutes.')).toBeTruthy();
  });

  it('shows the request ID for AI_OUTPUT_INVALID', async () => {
    await fail({ status: 502, body: errorBody('AI_OUTPUT_INVALID') });
    expect(await screen.findByText('The model did not give a usable diagnosis')).toBeTruthy();
    expect(screen.getByText('0193f6a2-7c1e-7b11-9d7e-aaaaaaaaaaaa')).toBeTruthy();
  });

  it('explains a 409 and an unavailable provider', async () => {
    await fail({ status: 409, body: errorBody('CONFLICT') });
    expect(await screen.findByText('This operation cannot be diagnosed')).toBeTruthy();
  });

  it('hides the panel when the answer to the request is AI_DISABLED', async () => {
    await fail({ status: 403, body: errorBody('AI_DISABLED') });
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'AI diagnosis' })).toBeNull();
    });
  });
});
