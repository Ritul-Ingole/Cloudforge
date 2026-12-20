import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AlternativesTable } from '../src/components/domain/AlternativesTable';
import { ChangeSummary } from '../src/components/domain/ChangeSummary';
import { CostBadge, costText } from '../src/components/domain/CostBadge';
import { CostTable } from '../src/components/domain/CostTable';
import { ExpiryCountdown } from '../src/components/domain/ExpiryCountdown';
import { PolicyResultList } from '../src/components/domain/PolicyResultList';
import { LiveRegionProvider } from '../src/components/shell/live-region';
import { TooltipProvider } from '../src/components/ui/tooltip';
import { parseCost, parsePlanDocument } from '../src/lib/plan-document';
import type { Candidate } from '../src/lib/plan-document';
import { makePlan } from './plans-fixtures';

function wrap(ui: React.ReactElement) {
  return render(
    <TooltipProvider>
      <LiveRegionProvider>{ui}</LiveRegionProvider>
    </TooltipProvider>,
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe('CostBadge', () => {
  it('renders each status as FRONTEND section 5 says', () => {
    expect(costText({ status: 'exact', hourlyUsd: '0' }).text).toBe('$0.00 (local)');
    expect(costText({ status: 'exact', hourlyUsd: '0.000000' }).text).toBe('$0.00 (local)');
    expect(costText({ status: 'exact', hourlyUsd: '0.12' }).text).toBe('$0.12/h');
    expect(costText({ status: 'estimated', hourlyUsd: '0.04' }).text).toBe('$0.04/h');
    expect(costText({ status: 'provisional', hourlyUsd: '0.04' }).text).toBe('≈ $0.04/h · provisional');
    expect(costText({ status: 'partial', hourlyUsd: '0.04' }).text).toBe('Unknown');
    expect(costText({ status: 'unknown', hourlyUsd: null }).text).toBe('Unknown');
    expect(costText(null).text).toBe('—');
  });

  it('never renders an unknown cost as $0', () => {
    for (const status of ['partial', 'unknown', 'estimated', 'provisional'] as const) {
      const { text } = costText({ status, hourlyUsd: null });
      expect(text).toBe('Unknown');
      expect(text).not.toContain('$0');
    }
    expect(costText({ status: 'unknown', hourlyUsd: '0' }).text).toBe('Unknown');
  });

  it('explains an unknown cost to keyboard and screen reader users', async () => {
    wrap(<CostBadge cost={{ status: 'partial', hourlyUsd: null }} />);
    const badge = screen.getByText('Unknown');
    expect(badge.getAttribute('tabindex')).toBe('0');
    expect(badge.getAttribute('aria-label')).toMatch(/never counted as \$0/);
    await userEvent.tab();
    expect(document.activeElement).toBe(badge);
  });

  it('shows a dash when there is no cost at all', () => {
    wrap(<CostBadge cost={null} />);
    expect(screen.getByText('—')).toBeTruthy();
  });
});

describe('CostTable', () => {
  it('lists line items with a verified flag in words, the assumptions and the total for the TTL', () => {
    const cost = parseCost({
      status: 'provisional',
      hourlyUsd: '0.0416',
      totalUsd: '1.0',
      oneTimeUsd: '0',
      lineItems: [
        {
          resource: 'module.api.x',
          dimension: 'vcpu',
          quantity: '0.25',
          unit: 'vCPU-hour',
          rateUsd: '0.04',
          hourlyUsd: '0.01',
          verified: true,
        },
        {
          resource: 'module.db.y',
          dimension: 'storage',
          quantity: '1',
          unit: 'GB',
          rateUsd: null,
          hourlyUsd: null,
          verified: false,
        },
      ],
      assumptions: ['Fargate Spot is not used.'],
      pricingVersion: 'aws.2026',
    });
    wrap(<CostTable cost={cost} ttlHours={24} />);
    const table = screen.getByRole('table', { name: 'Cost line items' });
    const rows = within(table).getAllByRole('row');
    expect(rows[1]?.textContent).toContain('Verified price');
    expect(rows[2]?.textContent).toContain('Not verified (assumed)');
    expect(rows[2]?.textContent).toContain('Unknown');
    expect(rows[2]?.textContent).not.toContain('$0');
    expect(screen.getByText('Total for 24 h:').nextSibling?.textContent).toBe('$1.00');
    expect(screen.getByText('Fargate Spot is not used.')).toBeTruthy();
    expect(screen.getByText('≈ $0.0416/h · provisional')).toBeTruthy();
  });

  it('says so when the plan has no cost section', () => {
    wrap(<CostTable cost={null} ttlHours={null} />);
    expect(screen.getByText('Cost is not available for this plan.')).toBeTruthy();
  });

  it('shows the real captured plan as exact zero with its local assumption', () => {
    const parsed = parsePlanDocument(makePlan().document);
    wrap(<CostTable cost={parsed.selected?.cost ?? null} ttlHours={parsed.inputs?.ttlHours ?? null} />);
    expect(screen.getByText('$0.00 (local)')).toBeTruthy();
    expect(screen.getByText('Local targets incur no cloud charges.')).toBeTruthy();
    expect(screen.getByText('No billable line items.')).toBeTruthy();
  });
});

describe('PolicyResultList', () => {
  const rows =
    parsePlanDocument({
      selected: {
        policy: [
          { ruleId: 'P-B-PASS', severity: 'deny', outcome: 'pass', message: 'Passed.' },
          { ruleId: 'P-W', severity: 'warn', outcome: 'warn', message: 'Careful.' },
          { ruleId: 'P-D', severity: 'deny', outcome: 'deny', message: 'No.', path: '/spec/x' },
          { ruleId: 'P-A-PASS', severity: 'warn', outcome: 'pass', message: 'Passed.' },
        ],
      },
    }).selected?.policy ?? [];

  it('lists denials first, then warnings, then the passed rules collapsed', () => {
    wrap(<PolicyResultList results={rows} />);
    const items = screen.getAllByRole('listitem').map((li) => li.textContent);
    expect(items[0]).toContain('Denied');
    expect(items[0]).toContain('P-D');
    expect(items[0]).toContain('/spec/x');
    expect(items[1]).toContain('Warning');
    const details = screen.getByText('Passed rules (2)').closest('details');
    expect(details?.hasAttribute('open')).toBe(false);
    // Passed rules are in code-point order inside the collapsed part.
    const passed = within(details as HTMLElement)
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(passed[0]).toContain('P-A-PASS');
    expect(passed[1]).toContain('P-B-PASS');
  });

  it('says so when nothing is available', () => {
    wrap(<PolicyResultList results={[]} />);
    expect(screen.getByText('No policy results are available.')).toBeTruthy();
  });
});

describe('ExpiryCountdown', () => {
  it('shows a dash for a deleted environment and "Expired" once past', () => {
    const { rerender } = wrap(<ExpiryCountdown expiresAt="2099-01-01T00:00:00.000Z" status="deleted" />);
    expect(screen.getByText('—')).toBeTruthy();
    rerender(
      <TooltipProvider>
        <LiveRegionProvider>
          <ExpiryCountdown expiresAt="2000-01-01T00:00:00.000Z" status="ready" />
        </LiveRegionProvider>
      </TooltipProvider>,
    );
    expect(screen.getByText('Expired')).toBeTruthy();
  });

  it('announces fewer than 15 minutes remaining once, and only when asked to', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T10:00:00.000Z'));
    const soon = '2027-01-01T10:10:00.000Z';
    wrap(<ExpiryCountdown expiresAt={soon} status="ready" announce />);
    expect(screen.getByTestId('live-region').textContent).toMatch(/^Expires in \d+ minutes\.$/);
    const first = screen.getByTestId('live-region').textContent;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(90_000);
    });
    expect(screen.getByTestId('live-region').textContent).toBe(first);
  });

  it('stays silent in a list and for more than 15 minutes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T10:00:00.000Z'));
    wrap(<ExpiryCountdown expiresAt="2027-01-01T10:10:00.000Z" status="ready" />);
    expect(screen.getByTestId('live-region').textContent).toBe('');
    cleanup();
    wrap(<ExpiryCountdown expiresAt="2027-01-01T12:00:00.000Z" status="ready" announce />);
    expect(screen.getByTestId('live-region').textContent).toBe('');
  });
});

describe('ChangeSummary', () => {
  it('shows counts, the change per address and a conforming plan', () => {
    const plan = makePlan();
    wrap(
      <ChangeSummary
        summary={plan.executionPlan?.changeSummary ?? {}}
        conformance={plan.executionPlan?.conformance ?? {}}
      />,
    );
    expect(screen.getByRole('list', { name: 'Change counts' }).textContent).toContain('4 to create');
    expect(screen.getByRole('table', { name: 'Changes per resource address' })).toBeTruthy();
    expect(screen.getByText('module.api.sim_container.this')).toBeTruthy();
    expect(screen.getByText('The execution plan matches the compiled plan.')).toBeTruthy();
  });

  it('lists what does not conform', () => {
    wrap(
      <ChangeSummary
        summary={{ counts: { create: 1 }, changes: [] }}
        conformance={{
          conforming: false,
          unexpected: [{ address: 'a.b', actions: 'delete' }],
          missing: ['c.d'],
          incompatible: [{ address: 'e.f', expected: 'create', actual: 'replace' }],
        }}
      />,
    );
    expect(screen.getByText('Unexpected change: a.b (delete)')).toBeTruthy();
    expect(screen.getByText('Missing: c.d')).toBeTruthy();
    expect(screen.getByText('Incompatible: e.f: expected create, actual replace')).toBeTruthy();
    expect(screen.getByText('No per-resource changes are listed.')).toBeTruthy();
  });

  it('does not invent a conformance result the server did not send', () => {
    wrap(<ChangeSummary summary={{}} conformance={{}} />);
    expect(screen.getByText('The conformance result is not available.')).toBeTruthy();
  });
});

describe('AlternativesTable', () => {
  const cand = (profile: string, over: Partial<Candidate> = {}): Candidate => ({
    profile,
    feasible: true,
    infeasibleReasons: [],
    cost: {
      status: 'estimated',
      hourlyUsd: '0.04',
      totalUsd: null,
      oneTimeUsd: null,
      lineItems: [],
      assumptions: [],
      pricingVersion: null,
    },
    policy: [],
    scores: { costPerHourUsd: '0.04', estimatedReadySeconds: 90, isolation: 100, parity: null },
    resources: [],
    ...over,
  });

  it('marks the selected row in text and shows unknown parity as "Unknown"', () => {
    wrap(
      <AlternativesTable
        selected={cand('minimal-cost')}
        alternatives={[
          cand('balanced', {
            scores: { costPerHourUsd: '0.08', estimatedReadySeconds: 30, isolation: 90, parity: 80 },
          }),
        ]}
        onReplan={vi.fn()}
        replanDisabledReason={null}
        pendingProfile={null}
      />,
    );
    const rows = screen.getAllByRole('row');
    expect(rows[1]?.textContent).toContain('Selected');
    expect(rows[1]?.getAttribute('data-selected')).toBe('true');
    expect(rows[1]?.textContent).toContain('Unknown');
    expect(rows[1]?.textContent).toContain('2 min');
    expect(rows[2]?.textContent).not.toContain('Selected');
    expect(rows[2]?.textContent).toContain('$0.08/h');
    expect(rows[2]?.textContent).toContain('30 s');
  });

  it('re-plans with another feasible profile, and not with an infeasible one or while disabled', async () => {
    const onReplan = vi.fn();
    const { rerender } = wrap(
      <AlternativesTable
        selected={cand('minimal-cost')}
        alternatives={[cand('balanced'), cand('other', { feasible: false, infeasibleReasons: ['Too big.'] })]}
        onReplan={onReplan}
        replanDisabledReason={null}
        pendingProfile={null}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Re-plan with the balanced profile' }));
    expect(onReplan).toHaveBeenCalledWith('balanced');
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Re-plan with the other profile' }).disabled,
    ).toBe(true);
    expect(screen.getByText('Too big.')).toBeTruthy();
    rerender(
      <TooltipProvider>
        <LiveRegionProvider>
          <AlternativesTable
            selected={cand('minimal-cost')}
            alternatives={[cand('balanced')]}
            onReplan={onReplan}
            replanDisabledReason="The environment is busy with another operation."
            pendingProfile={null}
          />
        </LiveRegionProvider>
      </TooltipProvider>,
    );
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Re-plan with the balanced profile' }).disabled,
    ).toBe(true);
    expect(screen.getByText('The environment is busy with another operation.')).toBeTruthy();
  });

  it('has no action column content when the user cannot create plans', () => {
    wrap(
      <AlternativesTable
        selected={cand('minimal-cost')}
        alternatives={[cand('balanced')]}
        onReplan={null}
        replanDisabledReason={null}
        pendingProfile={null}
      />,
    );
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says so when there is nothing to compare', () => {
    wrap(
      <AlternativesTable
        selected={null}
        alternatives={[]}
        onReplan={null}
        replanDisabledReason={null}
        pendingProfile={null}
      />,
    );
    expect(screen.getByText('No alternatives are available.')).toBeTruthy();
  });
});
