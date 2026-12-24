import type { WebhookDeliveryDto, WebhookSubscriptionDto } from '@cloudforge/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsSectionPage from '../src/app/o/[orgSlug]/settings/[section]/page';
import { WebhooksSection } from '../src/components/settings/WebhooksSection';
import { resetNavigation, setParams } from './navigation-mock';
import { base, renderAs, uuid } from './settings-fixtures';
import { errorBody } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

const list = `GET ${base}/webhook-subscriptions`;
const SECRET = 'whsec_SIGNING-SECRET-VALUE-0123456789-abcdefghijklmnopq';
const NEW_SECRET = 'whsec_ROTATED-SECRET-VALUE-0123456789-abcdefghijklmnop';

const subscription: WebhookSubscriptionDto = {
  id: uuid(700),
  url: 'https://hooks.example.com/in',
  description: 'ci hook',
  eventTypes: ['*'],
  status: 'active',
  consecutiveFailures: 0,
  createdAt: '2027-01-01T10:00:00.000Z',
  disabledAt: null,
};
const disabled: WebhookSubscriptionDto = {
  ...subscription,
  id: uuid(701),
  url: 'https://old.example.com/in',
  description: null,
  eventTypes: ['environment.ready', 'plan.created'],
  status: 'disabled',
  consecutiveFailures: 50,
  disabledAt: '2027-01-02T10:00:00.000Z',
};
const delivery = (n: number, over: Partial<WebhookDeliveryDto> = {}): WebhookDeliveryDto => ({
  id: uuid(800 + n),
  eventId: uuid(900 + n),
  eventType: 'environment.ready',
  status: 'succeeded',
  attemptCount: 1,
  nextAttemptAt: null,
  lastStatusCode: 200,
  lastError: null,
  createdAt: '2027-01-03T10:00:00.000Z',
  deliveredAt: '2027-01-03T10:00:01.000Z',
  ...over,
});

beforeEach(() => {
  resetNavigation();
});

describe('webhooks list', () => {
  it('shows the empty state', async () => {
    renderAs('owner', <WebhooksSection />, { [list]: { body: [] } });
    expect(await screen.findByText('No webhooks')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create webhook' })).toBeTruthy();
  });

  it('lists subscriptions with events, status and failures, and never a secret', async () => {
    renderAs('owner', <WebhooksSection />, { [list]: { body: [subscription, disabled] } });
    expect(await screen.findByText('https://hooks.example.com/in')).toBeTruthy();
    expect(screen.getByText('ci hook')).toBeTruthy();
    expect(screen.getByText('All events')).toBeTruthy();
    expect(screen.getByText('environment.ready, plan.created')).toBeTruthy();
    expect(screen.getByText('Active')).toBeTruthy();
    expect(screen.getByText('Disabled')).toBeTruthy();
    expect(screen.getByText('50 failed attempts in a row')).toBeTruthy();
    expect(document.body.textContent).not.toContain('whsec_');
  });

  it('shows a server error with a retry', async () => {
    renderAs('owner', <WebhooksSection />, { [list]: { status: 500, body: errorBody('INTERNAL') } });
    expect(await screen.findByRole('button', { name: /retry/i })).toBeTruthy();
  });
});

describe('creating a webhook', () => {
  it('shows the secret once and removes it from the DOM, caches and storage when the dialog closes', async () => {
    const { queryClient, calls } = renderAs('owner', <WebhooksSection />, {
      [list]: { body: [] },
      [`POST ${base}/webhook-subscriptions`]: { status: 201, body: { subscription, secret: SECRET } },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Create webhook' }));
    const dialog = await screen.findByRole('dialog', { name: 'Create webhook' });
    await userEvent.type(within(dialog).getByLabelText('Endpoint URL'), 'https://hooks.example.com/in');
    await userEvent.type(within(dialog).getByLabelText(/Description/), 'ci hook');
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'All events' }));
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'environment.ready' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create webhook' }));

    expect(await within(dialog).findByText(SECRET)).toBeTruthy();
    expect(within(dialog).getByText('This secret is shown only once.')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: /Copy signing secret/i })).toBeTruthy();
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.body).toEqual({
      url: 'https://hooks.example.com/in',
      eventTypes: ['environment.ready'],
      description: 'ci hook',
    });
    expect(post?.headers.get('idempotency-key')).toBeTruthy();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(document.body.textContent).not.toContain('SIGNING-SECRET-VALUE');
    await waitFor(() => {
      expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
    });
    const cached = JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
    );
    expect(cached).not.toContain('SIGNING-SECRET-VALUE');
    expect(
      JSON.stringify(window.localStorage) + JSON.stringify(window.sessionStorage) + document.cookie,
    ).not.toContain('SIGNING-SECRET-VALUE');
  });

  it('sends * for all events by default', async () => {
    const { calls } = renderAs('owner', <WebhooksSection />, {
      [list]: { body: [] },
      [`POST ${base}/webhook-subscriptions`]: { status: 201, body: { subscription, secret: SECRET } },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Create webhook' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Endpoint URL'), 'https://hooks.example.com/in');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create webhook' }));
    await within(dialog).findByText(SECRET);
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      url: 'https://hooks.example.com/in',
      eventTypes: ['*'],
    });
  });

  it('validates the URL and the event choice before calling the API', async () => {
    const { calls } = renderAs('owner', <WebhooksSection />, { [list]: { body: [] } });
    await userEvent.click(await screen.findByRole('button', { name: 'Create webhook' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'All events' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create webhook' }));
    expect(await within(dialog).findByText('Enter the URL that receives events.')).toBeTruthy();
    expect(within(dialog).getByText('Choose at least one event.')).toBeTruthy();
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('shows a refused URL (422) inline in the dialog', async () => {
    renderAs('owner', <WebhooksSection />, {
      [list]: { body: [] },
      [`POST ${base}/webhook-subscriptions`]: {
        status: 422,
        body: errorBody('WEBHOOK_URL_FORBIDDEN', 'The webhook URL is not allowed.'),
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Create webhook' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Endpoint URL'), 'https://10.0.0.1/in');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create webhook' }));
    expect(await within(dialog).findByText(/not allowed/i)).toBeTruthy();
    expect(within(dialog).queryByText(/shown only once/)).toBeNull();
  });
});

describe('managing a webhook', () => {
  it('queues a test delivery for an active subscription', async () => {
    const { calls } = renderAs('owner', <WebhooksSection />, {
      [list]: { body: [subscription] },
      [`POST ${base}/webhook-subscriptions/${subscription.id}/test`]: {
        status: 202,
        body: { deliveryId: uuid(1) },
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: `Send test to ${subscription.url}` }));
    expect((await screen.findAllByText('Test delivery queued.')).length).toBeGreaterThan(0);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('offers Enable, not Send test, for a disabled subscription and re-enables it with status active', async () => {
    let rows = [disabled];
    const { calls } = renderAs('owner', <WebhooksSection />, {
      [list]: () => ({ body: rows }),
      [`PATCH ${base}/webhook-subscriptions/${disabled.id}`]: () => {
        rows = [{ ...disabled, status: 'active', consecutiveFailures: 0, disabledAt: null }];
        return { body: rows[0] };
      },
    });
    expect(await screen.findByText('https://old.example.com/in')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Send test/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: `Enable ${disabled.url}` }));
    expect((await screen.findAllByText('Webhook enabled.')).length).toBeGreaterThan(0);
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ status: 'active' });
    expect(await screen.findByRole('button', { name: `Send test to ${disabled.url}` })).toBeTruthy();
  });

  it('rotates the secret after a confirmation, shows the new one once and drops it when closed', async () => {
    const { queryClient } = renderAs('owner', <WebhooksSection />, {
      [list]: { body: [subscription] },
      [`POST ${base}/webhook-subscriptions/${subscription.id}/rotate-secret`]: {
        body: { secret: NEW_SECRET },
      },
    });
    await userEvent.click(
      await screen.findByRole('button', { name: `Rotate secret of ${subscription.url}` }),
    );
    const confirm = await screen.findByRole('dialog', { name: 'Rotate signing secret' });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Rotate' }));
    const dialog = await screen.findByRole('dialog', { name: 'New signing secret' });
    expect(await within(dialog).findByText(NEW_SECRET)).toBeTruthy();
    expect(within(dialog).getByText('This secret is shown only once.')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(document.body.textContent).not.toContain('ROTATED-SECRET-VALUE');
    await waitFor(() => {
      expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
    });
  });

  it('deletes after a confirmation that names the URL', async () => {
    let rows = [subscription];
    const { calls } = renderAs('owner', <WebhooksSection />, {
      [list]: () => ({ body: rows }),
      [`DELETE ${base}/webhook-subscriptions/${subscription.id}`]: () => {
        rows = [];
        return { status: 204 };
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: `Delete ${subscription.url}` }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete webhook' });
    expect(within(dialog).getAllByText(/https:\/\/hooks\.example\.com\/in/).length).toBeGreaterThan(0);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    expect((await screen.findAllByText('Webhook deleted.')).length).toBeGreaterThan(0);
    expect(await screen.findByText('No webhooks')).toBeTruthy();
  });
});

describe('deliveries', () => {
  it('shows the delivery history with status, attempts and the stored error, and pages with Load more', async () => {
    const deliveriesPath = `GET ${base}/webhook-subscriptions/${subscription.id}/deliveries`;
    const { calls } = renderAs('owner', <WebhooksSection />, {
      [list]: { body: [subscription] },
      [deliveriesPath]: (call) =>
        new URLSearchParams(call.search).get('cursor') === 'next'
          ? { body: { items: [delivery(3, { eventType: 'plan.created' })], nextCursor: null } }
          : {
              body: {
                items: [
                  delivery(1, {
                    status: 'retrying',
                    attemptCount: 2,
                    lastStatusCode: 500,
                    lastError: 'HTTP 500',
                    nextAttemptAt: '2027-01-03T10:02:00.000Z',
                    deliveredAt: null,
                  }),
                  delivery(2, { eventType: 'cloudforge.ping' }),
                ],
                nextCursor: 'next',
              },
            },
    });
    await userEvent.click(await screen.findByRole('button', { name: `Deliveries of ${subscription.url}` }));
    expect(await screen.findByText('HTTP 500')).toBeTruthy();
    expect(screen.getByText('cloudforge.ping')).toBeTruthy();
    expect(
      within(screen.getByRole('table', { name: `Deliveries of ${subscription.url}` })).getByText('retrying'),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('plan.created')).toBeTruthy();
    expect(calls.filter((c) => c.path.endsWith('/deliveries')).length).toBe(2);
  });

  it('filters by status', async () => {
    const deliveriesPath = `GET ${base}/webhook-subscriptions/${subscription.id}/deliveries`;
    const { calls } = renderAs('owner', <WebhooksSection />, {
      [list]: { body: [subscription] },
      [deliveriesPath]: { body: { items: [], nextCursor: null } },
    });
    await userEvent.click(await screen.findByRole('button', { name: `Deliveries of ${subscription.url}` }));
    expect(await screen.findByText('No deliveries')).toBeTruthy();
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'abandoned');
    await waitFor(() => {
      expect(calls.some((c) => c.search.includes('status=abandoned'))).toBe(true);
    });
  });
});

describe('access', () => {
  it.each(['developer', 'viewer'] as const)(
    'shows the forbidden state for a %s and requests nothing',
    async (role) => {
      setParams({ section: 'webhooks' });
      const { calls } = renderAs(role, <SettingsSectionPage />, {});
      expect(await screen.findByText('Access denied')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Create webhook' })).toBeNull();
      expect(calls.some((c) => /webhook-subscriptions/.test(c.path))).toBe(false);
    },
  );

  it('shows a 403 from the API inline when a create is refused', async () => {
    renderAs('admin', <WebhooksSection />, {
      [list]: { body: [] },
      [`POST ${base}/webhook-subscriptions`]: { status: 403, body: errorBody('FORBIDDEN') },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Create webhook' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Endpoint URL'), 'https://hooks.example.com/in');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create webhook' }));
    expect(await within(dialog).findByText("You don't have permission to do this.")).toBeTruthy();
  });
});
