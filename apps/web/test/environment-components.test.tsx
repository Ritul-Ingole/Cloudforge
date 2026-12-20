import type { EventEnvelope, ResourceDto } from '@cloudforge/contracts';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { EndpointList, isSafeHttpUrl } from '../src/components/domain/EndpointList';
import { EventList, summarizeEvent } from '../src/components/domain/EventList';
import { ResourceTable } from '../src/components/domain/ResourceTable';
import { TooltipProvider } from '../src/components/ui/tooltip';

const event = (seq: number, type: string, data: unknown): EventEnvelope => ({
  id: `0193f6a2-0000-7000-8000-${String(seq).padStart(12, '0')}`,
  type: type as EventEnvelope['type'],
  schemaVersion: 1,
  source: 'cloudforge',
  organizationId: '0193f6a2-0000-7000-8000-0000000000a0',
  sequence: seq,
  subject: { kind: 'environment', id: '0193f6a2-0000-7000-8000-0000000000e1' },
  environmentId: '0193f6a2-0000-7000-8000-0000000000e1',
  correlationId: null,
  causationId: null,
  occurredAt: '2027-01-05T10:22:31.123Z',
  data: data as never,
});

describe('EndpointList', () => {
  it('links http and https endpoints in a new tab with noopener noreferrer, and says so', () => {
    render(
      <EndpointList endpoints={[{ component: 'web', url: 'http://localhost:8081', protocol: 'http' }]} />,
    );
    const link = screen.getByRole('link', { name: 'http://localhost:8081 (opens in a new tab)' });
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('never links a URL with another scheme', () => {
    render(<EndpointList endpoints={[{ component: 'web', url: 'javascript:alert(1)', protocol: 'http' }]} />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('javascript:alert(1)')).toBeTruthy();
    expect(isSafeHttpUrl('https://x.test')).toBe(true);
    expect(isSafeHttpUrl('data:text/html,x')).toBe(false);
    expect(isSafeHttpUrl('not a url')).toBe(false);
  });

  it('says so when there are no endpoints', () => {
    render(<EndpointList endpoints={[]} />);
    expect(screen.getByText('No endpoints are published yet.')).toBeTruthy();
  });
});

describe('EventList', () => {
  it('summarizes status changes and other data in one line, without ids or raw JSON', () => {
    expect(
      summarizeEvent(
        event(1, 'environment.status_changed', {
          environmentId: 'x',
          from: 'pending',
          to: 'provisioning',
          operationId: 'y',
          reason: null,
        }),
      ),
    ).toBe('pending → provisioning');
    expect(
      summarizeEvent(
        event(2, 'plan.status_changed', { planId: 'p', from: 'a', to: 'b', reason: 'superseded' }),
      ),
    ).toBe('a → b (superseded)');
    expect(
      summarizeEvent(
        event(3, 'environment.expiry_extended', {
          environmentId: 'x',
          expiresAt: '2027-01-06T00:00:00Z',
          extensionCount: 1,
        }),
      ),
    ).toBe('expiresAt: 2027-01-06T00:00:00Z, extensionCount: 1');
    expect(summarizeEvent(event(4, 'environment.deleted', { environmentId: 'x' }))).toBe('—');
    expect(
      summarizeEvent(event(5, 'environment.ready', { environmentId: 'x', endpoints: [{ url: 'u' }] })),
    ).toBe('—');
  });

  it('lists events newest first with their type and time', () => {
    render(
      <TooltipProvider>
        <EventList
          events={[
            event(1, 'environment.created', {}),
            event(3, 'environment.ready', {}),
            event(2, 'operation.queued', {}),
          ]}
        />
      </TooltipProvider>,
    );
    const table = screen.getByRole('table', { name: 'Events of this environment' });
    const rows = within(table)
      .getAllByRole('rowheader')
      .map((h) => h.textContent);
    expect(rows).toEqual(['environment.ready', 'operation.queued', 'environment.created']);
  });
});

describe('ResourceTable', () => {
  const resource = (address: string, status: ResourceDto['status']): ResourceDto => ({
    address,
    resourceType: 'sim_container',
    component: address.includes('env') ? null : 'web',
    status,
    providerId: null,
    attributes: {},
    lastObservedAt: null,
  });

  it('sorts by address in code-point order and states the status in words', () => {
    render(
      <TooltipProvider>
        <ResourceTable
          resources={[
            resource('module.web.b', 'present'),
            resource('module.env.a', 'orphaned'),
            resource('module.Web.c', 'unknown'),
          ]}
        />
      </TooltipProvider>,
    );
    const table = screen.getByRole('table', { name: 'Resources of this environment' });
    expect(
      within(table)
        .getAllByRole('rowheader')
        .map((h) => h.textContent),
    ).toEqual(['module.Web.c', 'module.env.a', 'module.web.b']);
    const rows = within(table).getAllByRole('row');
    expect(rows[1]?.textContent).toContain('Unknown');
    expect(rows[2]?.textContent).toContain('Orphaned');
    expect(rows[2]?.textContent).toContain('Environment');
    expect(rows[3]?.textContent).toContain('Never');
  });
});
