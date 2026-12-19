import type { SpecRevisionDto, SpecValidationResultDto } from '@cloudforge/contracts';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EditorView } from '@uiw/react-codemirror';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SpecEditorPage from '../src/app/o/[orgSlug]/projects/[projectId]/specs/[specId]/page';
import captured from './fixtures/spec-validations.json';
import { resetNavigation, router, setLocation, setParams } from './navigation-mock';
import { PROJECT_ID, base, makeSpec, page, uuid } from './projects-fixtures';
import { renderAs } from './settings-fixtures';
import { deferred, errorBody } from './test-utils';
import type { Call } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

type Capture = { yaml: string; response: SpecValidationResultDto };
const real = captured as unknown as Record<string, Capture>;
const cap = (key: string): Capture => {
  const found = real[key];
  if (!found) throw new Error(`missing capture ${key}`);
  return found;
};

const SPEC = makeSpec(1, { name: 'notes-spec', latestRevision: 2 });
const YAML_V2 = cap('valid').yaml;
const YAML_V1 = YAML_V2.replace('hours: 4', 'hours: 2');

function revision(n: number, contentYaml: string, over: Partial<SpecRevisionDto> = {}): SpecRevisionDto {
  return {
    id: uuid(500 + n),
    specId: SPEC.id,
    revision: n,
    source: 'manual',
    contentYaml,
    specDigest: `digest-of-r${String(n)}`,
    warnings: [],
    createdBy: { kind: 'user', id: uuid(3), displayName: 'carol' },
    createdAt: '2027-01-05T10:00:00.000Z',
    ...over,
  };
}

/** The validateSpec answers captured from the real API (see .cloudforge/evidence/CF-058). */
function validation(call: Call) {
  const yaml = (call.body as { contentYaml: string }).contentYaml;
  if (yaml.includes('target: nope')) return { body: cap('missingTarget').response };
  if (yaml.includes('bogus')) return { body: cap('unknownField').response };
  if (yaml.includes('port: 80\n')) return { body: cap('badPort').response };
  return { body: cap('valid').response };
}

function routes(over: Record<string, unknown> = {}) {
  return {
    [`GET ${base}/specs/${SPEC.id}`]: { body: SPEC },
    [`GET ${base}/specs/${SPEC.id}/revisions`]: {
      body: page([revision(2, YAML_V2, { source: 'analysis' }), revision(1, YAML_V1)]),
    },
    [`GET ${base}/specs/${SPEC.id}/revisions/2`]: { body: revision(2, YAML_V2, { source: 'analysis' }) },
    [`GET ${base}/specs/${SPEC.id}/revisions/1`]: { body: revision(1, YAML_V1) },
    [`POST ${base}/spec-validations`]: validation,
    ...over,
  } as never;
}

beforeEach(() => {
  resetNavigation();
  setParams({ projectId: PROJECT_ID, specId: SPEC.id });
  setLocation(`/o/acme/projects/${PROJECT_ID}/specs/${SPEC.id}`);
});

afterEach(() => {
  vi.useRealTimers();
});

function editorView(): EditorView {
  const dom = document.querySelector<HTMLElement>('.cm-editor');
  const view = dom ? EditorView.findFromDOM(dom) : null;
  if (!view) throw new Error('no editor');
  return view;
}

function edit(from: number, to: number, insert: string) {
  act(() => {
    editorView().dispatch({ changes: { from, to, insert } });
  });
}

/** Adds an unknown field to the first component, at the right indentation. */
function addBogus() {
  const at = YAML_V2.indexOf('      port: 3000');
  edit(at, at, '      bogus: 1\n');
}

const validations = (calls: Call[]) => calls.filter((c) => c.path.endsWith('/spec-validations'));

async function ready(role: Parameters<typeof renderAs>[0] = 'developer', over: Record<string, unknown> = {}) {
  const view = renderAs(role, <SpecEditorPage />, routes(over));
  await screen.findByRole('heading', { name: /notes-spec/ });
  await waitFor(() => {
    expect(editorView().state.doc.toString()).toBe(YAML_V2);
  });
  return view;
}

describe('S-09 spec editor: loading and states', () => {
  it('shows the editor with an accessible name, the revision label and the latest revision text', async () => {
    await ready();
    expect(screen.getByRole('textbox', { name: 'Spec YAML' })).toBeTruthy();
    const select = screen.getByLabelText('Revision');
    expect((select as HTMLSelectElement).selectedOptions[0]?.textContent).toMatch(
      /^Revision 2 · by carol · .+ · source: analysis$/,
    );
    expect(within(select).getAllByRole('option')).toHaveLength(2);
  });

  it('shows 404 as the not-found state', async () => {
    renderAs(
      'developer',
      <SpecEditorPage />,
      routes({ [`GET ${base}/specs/${SPEC.id}`]: { status: 404, body: errorBody('NOT_FOUND') } }),
    );
    expect(await screen.findByText('Not found')).toBeTruthy();
  });

  it('shows a server error with a retry button', async () => {
    renderAs(
      'developer',
      <SpecEditorPage />,
      routes({ [`GET ${base}/specs/${SPEC.id}`]: { status: 500, body: errorBody('INTERNAL') } }),
    );
    expect(await screen.findByText('Server error')).toBeTruthy();
    expect(screen.getByRole('button', { name: /retry/i })).toBeTruthy();
  });

  it('shows a loading state while the spec loads', () => {
    renderAs(
      'developer',
      <SpecEditorPage />,
      routes({ [`GET ${base}/specs/${SPEC.id}`]: () => new Promise(() => undefined) }),
    );
    expect(screen.getByText('Loading…')).toBeTruthy();
  });

  it('opens an empty editor for a spec without revisions', async () => {
    renderAs(
      'developer',
      <SpecEditorPage />,
      routes({ [`GET ${base}/specs/${SPEC.id}`]: { body: { ...SPEC, latestRevision: 0 } } }),
    );
    expect(await screen.findByText('No revisions yet.')).toBeTruthy();
    expect(editorView().state.doc.toString()).toBe('');
  });

  it('refuses a spec of another project', async () => {
    renderAs(
      'developer',
      <SpecEditorPage />,
      routes({ [`GET ${base}/specs/${SPEC.id}`]: { body: { ...SPEC, projectId: uuid(999) } } }),
    );
    expect(await screen.findByText('This spec does not belong to this project.')).toBeTruthy();
  });
});

describe('S-09 validation', () => {
  it('shows local issues at once, before the server has answered', async () => {
    const { calls } = await ready();
    const before = validations(calls).length;
    addBogus();
    await userEvent.click(screen.getByRole('tab', { name: /Issues/ }));
    expect(screen.getByRole('button', { name: /Unknown field "bogus"/ })).toBeTruthy();
    expect(validations(calls)).toHaveLength(before);
  });

  it('debounces 500 ms, aborts the previous request on a new edit and ignores answers for old text', async () => {
    const first = deferred<{ body: SpecValidationResultDto }>();
    let count = 0;
    const { calls } = await ready('developer', {
      [`POST ${base}/spec-validations`]: (call: Call) => {
        count += 1;
        return count === 1 ? first.promise : validation(call);
      },
    });
    vi.useFakeTimers();
    const hours = YAML_V2.indexOf('hours: 4');
    edit(hours + 7, hours + 8, '5');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(499);
    });
    expect(validations(calls)).toHaveLength(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(validations(calls)).toHaveLength(1);
    const firstSignal = validations(calls)[0]?.signal;
    edit(hours + 7, hours + 8, '6');
    expect(firstSignal?.aborted).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(validations(calls)).toHaveLength(2);
    // The answer for the first text arrives late and must be ignored: no error appears anywhere.
    first.resolve({ body: cap('unknownField').response });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    vi.useRealTimers();
    await userEvent.click(screen.getByRole('tab', { name: /Issues/ }));
    expect(await screen.findByText('No issues found.')).toBeTruthy();
    expect(screen.queryByText(/Unknown field/)).toBeNull();
  });

  it('shows what only the server can know (compile.target_not_found at /spec/target) and marks that line', async () => {
    await ready();
    const at = YAML_V2.indexOf('target: sim');
    edit(at + 8, at + 11, 'nope');
    await userEvent.click(screen.getByRole('tab', { name: /Issues/ }));
    const issue = await screen.findByRole('button', { name: /No enabled target named "nope"/ });
    expect(issue.textContent).toContain('compile.target_not_found');
    expect(issue.textContent).toContain('line 6, column 3');
  });

  it('does not call the server for a document over 64 KiB and blocks save with the server wording', async () => {
    const { calls } = await ready();
    vi.useFakeTimers();
    edit(YAML_V2.length, YAML_V2.length, `#${'x'.repeat(66_000)}\n`);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    vi.useRealTimers();
    expect(validations(calls)).toHaveLength(0);
    const save = screen.getByRole('button', { name: 'Save as new revision' });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    expect(document.getElementById('save-reason')?.textContent).toBe('The document is larger than 64 KiB.');
  });

  it('counts the 64 KiB limit in UTF-8 bytes, not characters', async () => {
    await ready();
    // 25,000 three-byte characters are 75,000 bytes but only 25,000 characters.
    edit(YAML_V2.length, YAML_V2.length, `#${'€'.repeat(25_000)}\n`);
    expect(document.getElementById('save-reason')?.textContent).toBe('The document is larger than 64 KiB.');
  });

  it('shows the normalized spec and its digest', async () => {
    await ready();
    await userEvent.click(screen.getByRole('tab', { name: 'Normalized' }));
    expect(await screen.findByText(/"ttlHours": 4/)).toBeTruthy();
    expect(screen.getByText(cap('valid').response.specDigest as string)).toBeTruthy();
  });
});

describe('S-09 issues and cursor', () => {
  it('moves the cursor to the issue line and focuses the editor when an issue is clicked', async () => {
    await ready();
    addBogus();
    await userEvent.click(screen.getByRole('tab', { name: /Issues/ }));
    const issue = await screen.findByRole('button', { name: /Unknown field "bogus"/ });
    await userEvent.click(issue);
    const view = editorView();
    const line = view.state.doc.lineAt(view.state.selection.main.head);
    expect(line.text.trim()).toBe('bogus: 1');
    expect(view.hasFocus).toBe(true);
  });

  it('announces new errors in an alert and puts a marker in the lint gutter', async () => {
    await ready();
    addBogus();
    await userEvent.click(screen.getByRole('tab', { name: /Issues/ }));
    expect((await screen.findByRole('alert')).textContent).toBe('1 error in the spec.');
    await waitFor(() => {
      expect(document.querySelector('.cm-lint-marker-error')).not.toBeNull();
    });
  });
});

describe('S-09 form and YAML stay in sync', () => {
  it('writes a form edit as one small change that keeps the cursor and the other lines', async () => {
    await ready();
    const view = editorView();
    act(() => {
      view.dispatch({ selection: { anchor: YAML_V2.length } });
    });
    const input = screen.getByLabelText('Time to live (hours)');
    fireEvent.change(input, { target: { value: '12' } });
    const next = view.state.doc.toString();
    expect(next).toContain('hours: 12');
    expect(next.replace('hours: 12', 'hours: 4')).toBe(YAML_V2);
    expect(view.state.selection.main.head).toBe(next.length);
  });

  it('shows a YAML edit in the form', async () => {
    await ready();
    const at = YAML_V2.indexOf('hours: 4');
    edit(at + 7, at + 8, '9');
    expect(screen.getByLabelText<HTMLInputElement>('Time to live (hours)').value).toBe('9');
  });

  it('keeps the component fields and links an error to its field with aria-describedby', async () => {
    await ready();
    const port = screen.getByLabelText('Port of web');
    expect((port as HTMLInputElement).value).toBe('3000');
    await userEvent.clear(port);
    await userEvent.type(port, '80');
    await waitFor(() => {
      expect(port.getAttribute('aria-invalid')).toBe('true');
    });
    await waitFor(() => {
      expect(port.getAttribute('aria-describedby')).toBeTruthy();
    });
    const described = document.getElementById(port.getAttribute('aria-describedby') ?? '');
    expect(described?.textContent).toMatch(/expected number to be >=1024/);
  });

  it('turns the form off with a message while the YAML has a syntax error', async () => {
    await ready();
    edit(0, 0, 'apiVersion: [\n');
    const tab = screen.getByRole('tab', { name: 'Form' });
    expect((tab as HTMLButtonElement).disabled).toBe(true);
    expect(tab.getAttribute('aria-describedby')).toBe('form-off');
    expect(document.getElementById('form-off')?.textContent).toMatch(/syntax error/i);
    expect(screen.getByRole('tab', { name: /Issues/ }).getAttribute('aria-selected')).toBe('true');
  });

  it('turns the form off for a document with an anchor', async () => {
    await ready();
    edit(0, 0, 'x: &a 1\n');
    expect(document.getElementById('form-off')?.textContent).toMatch(/not allowed/);
  });
});

describe('S-09 keyboard', () => {
  it('moves between tabs with the arrow keys', async () => {
    await ready();
    screen.getByRole('tab', { name: 'Form' }).focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: /Issues/ }));
  });

  it('does not trap Tab inside the editor', async () => {
    await ready();
    act(() => {
      editorView().contentDOM.focus();
    });
    await userEvent.tab();
    expect(document.activeElement?.closest('.cm-editor')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Form' }));
  });
});

describe('S-09 saving', () => {
  const saveButton = () =>
    screen.getByRole<HTMLButtonElement>('button', { name: /Save as new revision|Saving…/ });

  it('is disabled and says why when nothing changed, and when the spec has errors', async () => {
    await ready();
    expect(saveButton().disabled).toBe(true);
    expect(saveButton().getAttribute('aria-describedby')).toBe('save-reason');
    expect(document.getElementById('save-reason')?.textContent).toBe('There are no changes to save.');
    addBogus();
    expect(document.getElementById('save-reason')?.textContent).toBe('Fix the 1 error first.');
    expect(saveButton().disabled).toBe(true);
  });

  it('saves with the base revision, announces it, and blocks a double submit', async () => {
    const reply = deferred<{ status: number; body: SpecRevisionDto }>();
    const { calls } = await ready('developer', {
      [`POST ${base}/specs/${SPEC.id}/revisions`]: () => reply.promise,
    });
    const at = YAML_V2.indexOf('hours: 4');
    edit(at + 7, at + 8, '8');
    await waitFor(() => {
      expect(saveButton().disabled).toBe(false);
    });
    await userEvent.click(saveButton());
    expect(saveButton().disabled).toBe(true);
    await userEvent.click(saveButton());
    const saves = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/revisions'));
    expect(saves).toHaveLength(1);
    expect(saves[0]?.body).toEqual({ baseRevision: 2, contentYaml: editorView().state.doc.toString() });
    reply.resolve({ status: 201, body: revision(3, editorView().state.doc.toString()) });
    expect(await screen.findByText('Saved as revision 3', { selector: 'p' })).toBeTruthy();
    expect(screen.getByTestId('live-region').textContent).toContain('Saved as revision 3');
    expect(saveButton().disabled).toBe(true);
    expect(document.getElementById('save-reason')?.textContent).toBe('There are no changes to save.');
  });

  it('warnings never block saving', async () => {
    await ready();
    const at = YAML_V2.indexOf('      port: 3000');
    edit(at, at, '      env:\n        API_TOKEN:\n          value: sk_live_abcdef1234567890abcdef\n');
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'Issues (1)' })).toBeTruthy();
    });
    await waitFor(() => {
      expect(saveButton().disabled).toBe(false);
    });
  });

  it('moves focus to the error summary after a failed save', async () => {
    await ready('developer', {
      [`POST ${base}/specs/${SPEC.id}/revisions`]: {
        status: 422,
        body: errorBody('VALIDATION_FAILED', 'The spec is invalid.'),
      },
    });
    const at = YAML_V2.indexOf('hours: 4');
    edit(at + 7, at + 8, '8');
    await waitFor(() => {
      expect(saveButton().disabled).toBe(false);
    });
    await userEvent.click(saveButton());
    await waitFor(() => {
      expect(document.activeElement?.getAttribute('aria-label')).toBe('Error summary');
    });
    expect(within(document.activeElement as HTMLElement).getByRole('alert').textContent).toContain(
      'The spec is invalid.',
    );
  });

  it('hides Save for a viewer and makes the editor read-only', async () => {
    await ready('viewer');
    expect(screen.queryByRole('button', { name: 'Save as new revision' })).toBeNull();
    expect(screen.getByText('Saving needs the specs.write permission.')).toBeTruthy();
    expect(editorView().state.readOnly).toBe(true);
    expect(screen.queryByRole('link', { name: 'Create environment' })).toBeNull();
  });
});

describe('S-09 conflicts', () => {
  const conflictReply = {
    status: 409,
    body: {
      error: {
        code: 'VERSION_CONFLICT',
        message: 'The spec has a newer revision.',
        requestId: '0193f6a2-7c1e-7b11-9d7e-aaaaaaaaaaaa',
        details: [
          { path: '/baseRevision', code: 'stale_revision', message: 'stale', meta: { latestRevision: 4 } },
        ],
      },
    },
  };
  const YAML_V4 = YAML_V2.replace('hours: 4', 'hours: 24');

  async function conflicted(over: Record<string, unknown> = {}) {
    let posts = 0;
    const view = await ready('developer', {
      [`GET ${base}/specs/${SPEC.id}/revisions/4`]: { body: revision(4, YAML_V4) },
      [`POST ${base}/specs/${SPEC.id}/revisions`]: () => {
        posts += 1;
        return posts === 1 ? conflictReply : { status: 201, body: revision(5, 'saved') };
      },
      ...over,
    });
    const at = YAML_V2.indexOf('hours: 4');
    edit(at + 7, at + 8, '8');
    await waitFor(() => {
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save as new revision' }).disabled).toBe(
        false,
      );
    });
    await userEvent.click(screen.getByRole('button', { name: 'Save as new revision' }));
    return view;
  }

  it('asks "Open it or overwrite?" and shows the diff with the latest on the left', async () => {
    await conflicted();
    const dialog = await screen.findByRole('dialog', {
      name: 'A newer revision exists (r4). Open it or overwrite?',
    });
    const table = await within(dialog).findByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'Latest (r4)' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: 'Your text' })).toBeTruthy();
    expect(table.textContent).toContain('only in the latest revision: ');
    expect(table.textContent).toContain('hours: 24');
    expect(table.textContent).toContain('hours: 8');
  });

  it('keeps Overwrite off until the diff is shown, then saves on top of the latest revision', async () => {
    const latest = deferred<{ body: SpecRevisionDto }>();
    const { calls } = await conflicted({
      [`GET ${base}/specs/${SPEC.id}/revisions/4`]: () => latest.promise,
    });
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Overwrite' }).disabled).toBe(true);
    latest.resolve({ body: revision(4, YAML_V4) });
    await within(dialog).findByRole('table');
    const overwrite = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Overwrite' });
    await waitFor(() => {
      expect(overwrite.disabled).toBe(false);
    });
    await userEvent.click(overwrite);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    const saves = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/revisions'));
    expect(saves).toHaveLength(2);
    expect((saves[0]?.body as { baseRevision: number }).baseRevision).toBe(2);
    expect((saves[1]?.body as { baseRevision: number }).baseRevision).toBe(4);
    expect(await screen.findByText('Saved as revision 5', { selector: 'p' })).toBeTruthy();
  });

  it('opens the newer revision on request and drops the edits', async () => {
    let latestRevision = 2;
    await conflicted({
      [`GET ${base}/specs/${SPEC.id}`]: () => ({ body: { ...SPEC, latestRevision } }),
    });
    latestRevision = 4;
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('table');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Open r4' }));
    await waitFor(() => {
      expect(editorView().state.doc.toString()).toBe(YAML_V4);
    });
    expect(router.replace).toHaveBeenCalledWith(`/o/acme/projects/${PROJECT_ID}/specs/${SPEC.id}`);
  });
});

describe('S-09 revisions and navigation', () => {
  it('opens an old revision read-only with a banner and a link to the latest', async () => {
    setLocation(`/o/acme/projects/${PROJECT_ID}/specs/${SPEC.id}`, '?revision=1');
    renderAs('owner', <SpecEditorPage />, routes());
    expect(await screen.findByText('You are viewing revision 1')).toBeTruthy();
    await waitFor(() => {
      expect(editorView().state.doc.toString()).toBe(YAML_V1);
    });
    expect(editorView().contentDOM.getAttribute('contenteditable')).toBe('false');
    expect(screen.queryByRole('button', { name: 'Save as new revision' })).toBeNull();
    const link = screen.getByRole('link', { name: 'Open the latest revision' });
    expect(link.getAttribute('href')).toBe(`/o/acme/projects/${PROJECT_ID}/specs/${SPEC.id}`);
  });

  it('switches revision through the router, asking first when there are unsaved edits', async () => {
    await ready();
    await userEvent.selectOptions(screen.getByLabelText('Revision'), '1');
    expect(router.push).toHaveBeenCalledWith(`/o/acme/projects/${PROJECT_ID}/specs/${SPEC.id}?revision=1`);
    router.push.mockReset();
    const at = YAML_V2.indexOf('hours: 4');
    edit(at + 7, at + 8, '8');
    await userEvent.selectOptions(screen.getByLabelText('Revision'), '1');
    expect(router.push).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Discard changes' }));
    expect(router.push).toHaveBeenCalledWith(`/o/acme/projects/${PROJECT_ID}/specs/${SPEC.id}?revision=1`);
  });

  it('links Create environment to S-12 with the project and the spec, and asks before leaving unsaved edits', async () => {
    await ready();
    const href = `/o/acme/environments/new?projectId=${PROJECT_ID}&specId=${SPEC.id}`;
    expect(screen.getByRole('link', { name: 'Create environment' }).getAttribute('href')).toBe(href);
    const at = YAML_V2.indexOf('hours: 4');
    edit(at + 7, at + 8, '8');
    await userEvent.click(screen.getByRole('link', { name: 'Create environment' }));
    expect(router.push).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Discard changes' }));
    expect(router.push).toHaveBeenCalledWith(href);
  });
});
