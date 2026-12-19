import type { ComponentOverridesDoc } from '@cloudforge/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OverridesDrawer,
  docFromForm,
  formFromDoc,
  validateForm,
} from '../src/components/domain/OverridesDrawer';
import { resetNavigation } from './navigation-mock';
import { PROJECT_ID, base } from './projects-fixtures';
import { renderAs } from './settings-fixtures';
import { deferred, errorBody } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

beforeEach(() => {
  resetNavigation();
});

const EMPTY: ComponentOverridesDoc = { components: {}, edges: { add: [], remove: [] } };
const path = `${base}/projects/${PROJECT_ID}/component-overrides`;
const dto = (version: number, overrides: ComponentOverridesDoc = EMPTY) => ({
  version,
  overrides,
  updatedAt: version === 0 ? null : '2027-01-05T10:00:00.000Z',
});

function Host({ onOpenChange }: { onOpenChange?: ((open: boolean) => void) | undefined }) {
  const [open, setOpen] = useState(true);
  return (
    <OverridesDrawer
      projectId={PROJECT_ID}
      componentNames={['web', 'api', 'db']}
      open={open}
      onOpenChange={(next) => {
        onOpenChange?.(next);
        setOpen(next);
      }}
    />
  );
}

async function openDrawer(routes: Record<string, unknown>, onOpenChange?: (open: boolean) => void) {
  const view = renderAs('developer', <Host onOpenChange={onOpenChange} />, routes as never);
  const dialog = await screen.findByRole('dialog', { name: 'Edit component overrides' });
  await within(dialog).findByLabelText('Port of api');
  return { ...view, dialog };
}

describe('overrides drawer', () => {
  it('reads the overrides, saves with If-Match set to their ETag, toasts and closes', async () => {
    const onOpenChange = vi.fn();
    const { calls, dialog } = await openDrawer(
      {
        [`GET ${path}`]: { body: dto(3) },
        [`PUT ${path}`]: { body: dto(4) },
      },
      onOpenChange,
    );
    await userEvent.type(within(dialog).getByLabelText('Port of api'), '9090');
    await userEvent.selectOptions(within(dialog).getByLabelText('Exposure of web'), 'internal');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save overrides' }));
    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
    const put = calls.find((c) => c.method === 'PUT');
    expect(put?.headers.get('if-match')).toBe('"3"');
    expect(put?.body).toEqual({
      overrides: {
        components: { api: { port: 9090 }, web: { expose: 'internal' } },
        edges: { add: [], remove: [] },
      },
    });
    expect((await screen.findAllByText('Overrides saved.')).length).toBeGreaterThan(0);
  });

  it('sends environment entries and edge changes in the shape of the contract', async () => {
    const { calls, dialog } = await openDrawer({
      [`GET ${path}`]: { body: dto(0) },
      [`PUT ${path}`]: { body: dto(1) },
    });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add an environment entry to api' }));
    await userEvent.type(within(dialog).getByLabelText('api entry 1 name'), 'LOG_LEVEL');
    await userEvent.type(within(dialog).getByLabelText('api entry 1 value'), 'debug');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add to: Added dependency' }));
    await userEvent.selectOptions(within(dialog).getByLabelText('Added dependency 1 from'), 'web');
    await userEvent.selectOptions(within(dialog).getByLabelText('Added dependency 1 to'), 'db');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save overrides' }));
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'PUT')).toBe(true);
    });
    const put = calls.find((c) => c.method === 'PUT');
    expect(put?.headers.get('if-match')).toBe('"0"');
    expect(put?.body).toEqual({
      overrides: {
        components: { api: { env: { LOG_LEVEL: { value: 'debug' } } } },
        edges: { add: [{ from: 'web', to: 'db' }], remove: [] },
      },
    });
  });

  it('shows the banner and Reload on VERSION_CONFLICT, and Reload resets the form to the stored version', async () => {
    let reads = 0;
    const { dialog } = await openDrawer({
      [`GET ${path}`]: () => {
        reads += 1;
        return {
          body:
            reads === 1
              ? dto(3)
              : dto(4, { components: { api: { port: 7000 } }, edges: { add: [], remove: [] } }),
        };
      },
      [`PUT ${path}`]: { status: 409, body: errorBody('VERSION_CONFLICT', 'Changed.') },
    });
    await userEvent.type(within(dialog).getByLabelText('Port of api'), '9090');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save overrides' }));
    expect(await within(dialog).findByText('This was changed by someone else')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reload' }));
    await waitFor(() => {
      expect(within(dialog).getByLabelText<HTMLInputElement>('Port of api').value).toBe('7000');
    });
    expect(within(dialog).queryByText('This was changed by someone else')).toBeNull();
    expect(reads).toBe(2);
  });

  it('refuses an invalid port: nothing is sent, the summary is an alert and the field is linked to its message', async () => {
    const { calls, dialog } = await openDrawer({ [`GET ${path}`]: { body: dto(0) } });
    const port = within(dialog).getByLabelText('Port of api');
    await userEvent.type(port, 'abc');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save overrides' }));
    const summary = await within(dialog).findByRole('alert');
    expect(summary.textContent).toContain('Fix these fields before saving');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    expect(port.getAttribute('aria-invalid')).toBe('true');
    const message = document.getElementById(port.getAttribute('aria-describedby') ?? '');
    expect(message?.textContent).toBe('Enter a whole number from 1 to 65535.');
    expect(
      within(summary)
        .getByRole('link', { name: 'Enter a whole number from 1 to 65535.' })
        .getAttribute('href'),
    ).toBe(`#${port.id}`);
    await waitFor(() => {
      expect(document.activeElement).toBe(summary);
    });
  });

  it('refuses a health path without a leading slash', async () => {
    const { calls, dialog } = await openDrawer({ [`GET ${path}`]: { body: dto(0) } });
    await userEvent.type(within(dialog).getByLabelText('Health check path of web'), 'healthz');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save overrides' }));
    const field = within(dialog).getByLabelText('Health check path of web');
    expect(document.getElementById(field.getAttribute('aria-describedby') ?? '')?.textContent).toContain(
      'starts with "/"',
    );
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('traps focus in the dialog and closes on Esc when nothing is being saved', async () => {
    const onOpenChange = vi.fn();
    const { dialog } = await openDrawer({ [`GET ${path}`]: { body: dto(0) } }, onOpenChange);
    expect(dialog.contains(document.activeElement)).toBe(true);
    for (let i = 0; i < 12; i += 1) {
      await userEvent.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    await userEvent.keyboard('{Escape}');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('ignores Esc and the Close button while a save is in flight, and blocks a second save', async () => {
    const held = deferred<{ body: unknown }>();
    const onOpenChange = vi.fn();
    const { calls, dialog } = await openDrawer(
      { [`GET ${path}`]: { body: dto(0) }, [`PUT ${path}`]: () => held.promise },
      onOpenChange,
    );
    await userEvent.type(within(dialog).getByLabelText('Port of db'), '5433');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save overrides' }));
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Saving…' }));
    await userEvent.keyboard('{Escape}');
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Close' }).disabled).toBe(true);
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
    held.resolve({ body: dto(1) });
    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });

  it('shows another failure with its request ID and keeps the drawer open', async () => {
    const onOpenChange = vi.fn();
    const { dialog } = await openDrawer(
      { [`GET ${path}`]: { body: dto(0) }, [`PUT ${path}`]: { status: 500, body: errorBody('INTERNAL') } },
      onOpenChange,
    );
    await userEvent.type(within(dialog).getByLabelText('Port of db'), '5433');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save overrides' }));
    expect(await within(dialog).findByText('Server error')).toBeTruthy();
    expect(within(dialog).getByRole('alert')).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('shows components that only exist in the stored overrides, so an exclusion can be undone', async () => {
    const stored: ComponentOverridesDoc = {
      components: { cache: { exclude: true } },
      edges: { add: [], remove: [] },
    };
    const { dialog } = await openDrawer({ [`GET ${path}`]: { body: dto(2, stored) } });
    expect(within(dialog).getByRole('group', { name: 'cache' })).toBeTruthy();
    expect(
      within(dialog)
        .getByRole('checkbox', { name: 'Exclude cache from the environment' })
        .getAttribute('data-state'),
    ).toBe('checked');
  });
});

describe('overrides form helpers', () => {
  it('round-trips a stored document', () => {
    const doc: ComponentOverridesDoc = {
      components: {
        api: {
          exclude: true,
          port: 8081,
          env: {
            A: { value: 'x' },
            B: { secretRef: 'db-password' },
            C: { fromComponent: { name: 'db', output: 'connectionUrl' } },
            D: { remove: true },
          },
        },
      },
      edges: { add: [{ from: 'web', to: 'db' }], remove: [{ from: 'api', to: 'db' }] },
    };
    const out = docFromForm(formFromDoc(doc, ['api', 'db', 'web']));
    expect(out).toEqual(doc);
    expect(validateForm(formFromDoc(doc, ['api'])).doc).toEqual(doc);
  });

  it('leaves out empty fields and half-filled edges', () => {
    const form = formFromDoc(EMPTY, ['api']);
    form.add = [{ key: 1, from: 'api', to: '' }];
    expect(docFromForm(form)).toEqual({ components: {}, edges: { add: [], remove: [] } });
  });
});
