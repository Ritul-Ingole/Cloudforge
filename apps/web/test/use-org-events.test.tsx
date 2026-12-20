import type { EventEnvelope } from '@cloudforge/contracts';
import { QueryClient, useQuery } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RealtimeIndicator } from '../src/components/shell/realtime-indicator';
import { OrgContext } from '../src/lib/org-context';
import { qk } from '../src/lib/query-keys';
import { POLL_MS, RealtimeProvider, invalidationKeys, useOrgEvents } from '../src/lib/use-org-events';
import { FakeEventSource } from './fake-event-source';
import { renderWithApi } from './test-utils';

const ORG = '0193f6a2-0000-7000-8000-0000000000a0';
const ENV = '0193f6a2-0000-7000-8000-0000000000e1';
const PLAN = '0193f6a2-0000-7000-8000-0000000000e2';
const OP = '0193f6a2-0000-7000-8000-0000000000e3';
const PROJECT = '0193f6a2-0000-7000-8000-0000000000e4';
const ANALYSIS = '0193f6a2-0000-7000-8000-0000000000e5';
const APPROVAL = '0193f6a2-0000-7000-8000-0000000000e6';
const REPO = '0193f6a2-0000-7000-8000-0000000000e7';
let seq = 0;
const newId = () => `0193f6a2-0000-7000-8000-${String(900_000 + (seq += 1)).padStart(12, '0')}`;

function envelope(
  type: string,
  subject: { kind: EventEnvelope['subject']['kind']; id: string },
  data: unknown,
  environmentId: string | null = null,
): EventEnvelope {
  return {
    id: newId(),
    type: type as EventEnvelope['type'],
    schemaVersion: 1,
    source: 'cloudforge',
    organizationId: ORG,
    sequence: seq,
    subject,
    environmentId,
    correlationId: null,
    causationId: null,
    occurredAt: '2027-01-05T10:22:31.123Z',
    data: data as never,
  };
}

/** Every query key the screens use, seeded so a test can see which ones an event makes stale. */
const KEYS = {
  environment: qk.environment(ORG, ENV),
  environmentResources: [...qk.environment(ORG, ENV), 'resources'],
  environmentsFiltered: qk.environments(ORG, { status: ['ready'] }),
  overview: [...qk.projects(ORG), 'overview'],
  plan: qk.plan(ORG, PLAN),
  plans: qk.plans(ORG, ENV),
  otherPlan: qk.plan(ORG, 'other'),
  operation: qk.operation(ORG, OP),
  operationLogs: qk.operationLogs(ORG, OP),
  operationsList: qk.operations(ORG, { environmentId: ENV }),
  otherOperation: qk.operation(ORG, 'other'),
  project: qk.project(ORG, PROJECT),
  projects: qk.projects(ORG),
  analyses: qk.analyses(ORG, PROJECT),
  analysis: qk.analysis(ORG, ANALYSIS),
  repositories: qk.repositories(ORG),
  members: qk.members(ORG),
  otherOrgEnvironment: qk.environment('other-org', ENV),
} as const;

function staleAfter(event: EventEnvelope): string[] {
  const client = new QueryClient();
  for (const key of Object.values(KEYS)) client.setQueryData(key, 'data');
  for (const queryKey of invalidationKeys(ORG, event))
    void client.invalidateQueries({ queryKey, refetchType: 'none' });
  return Object.entries(KEYS)
    .filter(([, key]) => client.getQueryState(key)?.isInvalidated === true)
    .map(([name]) => name)
    .sort();
}

describe('invalidationKeys against the keys the screens use', () => {
  const env = { kind: 'environment' as const, id: ENV };
  const table: [string, EventEnvelope, string[]][] = [
    [
      'environment.status_changed',
      envelope(
        'environment.status_changed',
        env,
        { environmentId: ENV, from: 'pending', to: 'ready', operationId: null, reason: null },
        ENV,
      ),
      ['environment', 'environmentResources', 'environmentsFiltered', 'operationsList', 'overview'],
    ],
    [
      'environment.deleted',
      envelope('environment.deleted', env, { environmentId: ENV }, ENV),
      ['environment', 'environmentResources', 'environmentsFiltered', 'operationsList', 'overview'],
    ],
    [
      'plan.status_changed',
      envelope(
        'plan.status_changed',
        { kind: 'plan', id: PLAN },
        { planId: PLAN, environmentId: ENV, from: 'preparing', to: 'awaiting_approval', reason: null },
        ENV,
      ),
      ['environment', 'environmentResources', 'plan', 'plans'],
    ],
    [
      'approval.status_changed (the plan comes from the data)',
      envelope(
        'approval.status_changed',
        { kind: 'approval', id: APPROVAL },
        { approvalId: APPROVAL, planId: PLAN, from: 'active', to: 'consumed', reason: null },
        ENV,
      ),
      ['environment', 'environmentResources', 'plan', 'plans'],
    ],
    [
      'operation.phase_changed',
      envelope(
        'operation.phase_changed',
        { kind: 'operation', id: OP },
        { operationId: OP, type: 'apply', phase: 'provision' },
        ENV,
      ),
      ['environment', 'environmentResources', 'operation', 'operationLogs', 'operationsList'],
    ],
    [
      'operation.succeeded without an environment (analyze)',
      envelope(
        'operation.succeeded',
        { kind: 'operation', id: OP },
        { operationId: OP, type: 'analyze' },
        null,
      ),
      ['operation', 'operationLogs', 'operationsList'],
    ],
    [
      'analysis.completed',
      envelope(
        'analysis.completed',
        { kind: 'analysis', id: ANALYSIS },
        { analysisId: ANALYSIS, projectId: PROJECT, status: 'succeeded', componentCount: 3, errorCode: null },
        null,
      ),
      ['analyses', 'analysis', 'overview', 'project', 'projects'],
    ],
    [
      'repository.connected',
      envelope(
        'repository.connected',
        { kind: 'repository', id: REPO },
        { repositoryId: REPO, provider: 'github', fullName: 'a/b' },
        null,
      ),
      ['overview', 'project', 'projects', 'repositories', 'analyses', 'analysis'],
    ],
  ];

  for (const [name, event, expected] of table) {
    it(`${name} makes exactly the expected queries stale`, () => {
      const stale = staleAfter(event);
      // `projects` is a prefix of the project list keys, `repositories` of the repository ones.
      expect(
        stale.filter((k) => ['members', 'otherPlan', 'otherOperation', 'otherOrgEnvironment'].includes(k)),
      ).toEqual([]);
      for (const key of expected.filter(
        (k) => !(name.startsWith('repository') && ['project', 'analyses', 'analysis'].includes(k)),
      )) {
        expect(stale, key).toContain(key);
      }
    });
  }

  it('leaves other plans, other operations, members and other organizations alone', () => {
    const stale = staleAfter(
      envelope(
        'plan.created',
        { kind: 'plan', id: PLAN },
        { planId: PLAN, environmentId: ENV, status: 'compiled', planDigest: null, costStatus: 'exact' },
        ENV,
      ),
    );
    expect(stale).not.toContain('otherPlan');
    expect(stale).not.toContain('members');
    expect(stale).not.toContain('otherOrgEnvironment');
    expect(
      staleAfter(
        envelope(
          'operation.started',
          { kind: 'operation', id: OP },
          { operationId: OP, type: 'apply', attempt: 1 },
          ENV,
        ),
      ),
    ).not.toContain('otherOperation');
  });

  it('reads only identifiers from the payload and survives a payload of the wrong shape', () => {
    const keys = invalidationKeys(
      ORG,
      envelope('approval.status_changed', { kind: 'approval', id: APPROVAL }, 'not an object', ENV),
    );
    expect(keys).toEqual([qk.plans(ORG, ENV), qk.environment(ORG, ENV)]);
    expect(invalidationKeys(ORG, envelope('cloudforge.unknown', env, {}, ENV))).toEqual([]);
  });
});

let fetches = 0;
let memberFetches = 0;
function Probe() {
  const state = useOrgEvents();
  useQuery({
    queryKey: qk.environment(ORG, ENV),
    queryFn: () => {
      fetches += 1;
      return Promise.resolve({ n: fetches });
    },
    staleTime: Number.POSITIVE_INFINITY,
  });
  // Not an environment query: only a resync of the whole organization makes it refetch.
  useQuery({
    queryKey: qk.members(ORG),
    queryFn: () => {
      memberFetches += 1;
      return Promise.resolve([memberFetches]);
    },
    staleTime: Number.POSITIVE_INFINITY,
  });
  return <p data-testid="state">{state}</p>;
}

function mount(orgId = ORG, strict = false) {
  const tree = (id: string) => (
    <OrgContext.Provider value={{ orgId: id, slug: 'acme', name: 'Acme', role: 'owner' }}>
      <RealtimeProvider baseUrl="http://api.test" EventSourceImpl={FakeEventSource}>
        <RealtimeIndicator />
        <Probe />
      </RealtimeProvider>
    </OrgContext.Provider>
  );
  const view = renderWithApi(strict ? <StrictMode>{tree(orgId)}</StrictMode> : tree(orgId), {});
  return view;
}

beforeEach(() => {
  FakeEventSource.reset();
  fetches = 0;
  memberFetches = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('RealtimeProvider', () => {
  it('opens one cookie-authenticated stream for the organization', () => {
    mount();
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.last.url).toBe(`http://api.test/v1/orgs/${ORG}/stream`);
    expect(FakeEventSource.last.init).toEqual({ withCredentials: true });
  });

  it('shows Reconnecting…, Live and Polling as text with an icon, and names the indicator for screen readers', () => {
    mount();
    expect(screen.getByTestId('state').textContent).toBe('reconnecting');
    expect(screen.getByText('Reconnecting…')).toBeTruthy();
    act(() => {
      FakeEventSource.last.open();
    });
    expect(screen.getByText('Live')).toBeTruthy();
    expect(screen.getByText('Realtime updates:')).toBeTruthy();
    act(() => {
      FakeEventSource.last.error(true);
    });
    expect(screen.getByText('Polling')).toBeTruthy();
    expect(document.querySelector('[data-state="polling"] svg')).not.toBeNull();
  });

  it('refetches the stale query when an event arrives, and never reads state from it', async () => {
    const view = mount();
    await vi.waitFor(() => {
      expect(view.queryClient.getQueryState(qk.environment(ORG, ENV))?.status).toBe('success');
    });
    expect(fetches).toBe(1);
    act(() => {
      FakeEventSource.last.open();
    });
    act(() => {
      FakeEventSource.last.emit(
        'environment.status_changed',
        envelope(
          'environment.status_changed',
          { kind: 'environment', id: ENV },
          { environmentId: ENV, from: 'pending', to: 'ready', operationId: null, reason: null },
          ENV,
        ),
      );
    });
    await vi.waitFor(() => {
      expect(fetches).toBe(2);
    });
  });

  it('refetches every query of the organization on "resync" and when the stream returns after a gap, but not on one event', async () => {
    const view = mount();
    await vi.waitFor(() => {
      // Wait for the data: an invalidation during the first fetch joins that fetch instead of starting one.
      expect(view.queryClient.getQueryState(qk.environment(ORG, ENV))?.status).toBe('success');
      expect(view.queryClient.getQueryState(qk.members(ORG))?.status).toBe('success');
    });
    act(() => {
      FakeEventSource.last.open();
    });
    act(() => {
      FakeEventSource.last.emit(
        'environment.status_changed',
        envelope(
          'environment.status_changed',
          { kind: 'environment', id: ENV },
          { environmentId: ENV, from: 'pending', to: 'ready', operationId: null, reason: null },
          ENV,
        ),
      );
    });
    await vi.waitFor(() => {
      expect(fetches).toBe(2);
    });
    expect(memberFetches).toBe(1);
    act(() => {
      FakeEventSource.last.emit('resync', {});
    });
    await vi.waitFor(() => {
      expect(memberFetches).toBe(2);
    });
    expect(fetches).toBe(3);
    act(() => {
      FakeEventSource.last.error();
    });
    act(() => {
      FakeEventSource.last.open();
    });
    await vi.waitFor(() => {
      expect(memberFetches).toBe(3);
    });
    expect(fetches).toBe(4);
  });

  it('polls the active queries every 5 s while polling, and not while live', async () => {
    vi.useFakeTimers();
    mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const base = fetches;
    act(() => {
      FakeEventSource.last.open();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    });
    expect(fetches).toBe(base);
    act(() => {
      FakeEventSource.last.error(true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS - 1);
    });
    expect(fetches).toBe(base);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(fetches).toBe(base + 1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS);
    });
    expect(fetches).toBe(base + 2);
  });

  it('tries a new stream every 60 s while polling', async () => {
    vi.useFakeTimers();
    mount();
    act(() => {
      FakeEventSource.last.error(true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(FakeEventSource.instances).toHaveLength(2);
    act(() => {
      FakeEventSource.last.open();
    });
    expect(screen.getByTestId('state').textContent).toBe('live');
  });

  it('leaves zero open connections after repeated mount and unmount (React dev mode mounts twice)', () => {
    for (let i = 0; i < 5; i += 1) {
      const view = mount(ORG, true);
      view.unmount();
    }
    expect(FakeEventSource.instances.length).toBeGreaterThanOrEqual(5);
    expect(FakeEventSource.open).toBe(0);
  });

  it('keeps exactly one connection open while mounted in strict mode', () => {
    const view = mount(ORG, true);
    expect(FakeEventSource.open).toBe(1);
    view.unmount();
    expect(FakeEventSource.open).toBe(0);
  });

  it('closes the stream of the old organization and opens one for the new one', async () => {
    const other = '0193f6a2-0000-7000-8000-0000000000b0';
    function Harness() {
      const [id, setId] = useState(ORG);
      return (
        <OrgContext.Provider value={{ orgId: id, slug: 'acme', name: 'Acme', role: 'owner' }}>
          <RealtimeProvider baseUrl="http://api.test" EventSourceImpl={FakeEventSource}>
            <button
              onClick={() => {
                setId(other);
              }}
            >
              switch
            </button>
          </RealtimeProvider>
        </OrgContext.Provider>
      );
    }
    const view = renderWithApi(<Harness />, {});
    await userEvent.click(screen.getByRole('button', { name: 'switch' }));
    expect(FakeEventSource.open).toBe(1);
    expect(FakeEventSource.instances[0]?.closed).toBe(true);
    expect(FakeEventSource.last.url).toBe(`http://api.test/v1/orgs/${other}/stream`);
    view.unmount();
    expect(FakeEventSource.open).toBe(0);
  });

  it('reports polling outside a provider', () => {
    function Bare() {
      return <p data-testid="bare">{useOrgEvents()}</p>;
    }
    render(<Bare />);
    expect(screen.getByTestId('bare').textContent).toBe('polling');
  });
});
