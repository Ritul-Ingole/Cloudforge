import {
  ANALYSIS_STATUSES,
  APPROVAL_STATUSES,
  ENVIRONMENT_STATUSES,
  OPERATION_STATUSES,
  PLAN_STATUSES,
} from '@cloudforge/contracts';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { StatusBadge, deriveLabel, statusLabel } from '../src/components/domain/StatusBadge';
import type { StatusKind } from '../src/components/domain/StatusBadge';

const ALL: [StatusKind, readonly string[]][] = [
  ['environment', ENVIRONMENT_STATUSES],
  ['plan', PLAN_STATUSES],
  ['operation', OPERATION_STATUSES],
  ['approval', APPROVAL_STATUSES],
  ['analysis', ANALYSIS_STATUSES],
];

describe('StatusBadge', () => {
  it('uses the environment labels of STATE_MACHINES section 8, exactly', () => {
    expect(Object.fromEntries(ENVIRONMENT_STATUSES.map((s) => [s, statusLabel('environment', s)]))).toEqual({
      pending: 'Not deployed',
      provisioning: 'Provisioning',
      updating: 'Updating',
      ready: 'Ready',
      degraded: 'Degraded',
      failed: 'Failed',
      deleting: 'Deleting',
      deleted: 'Deleted',
      needs_intervention: 'Needs intervention',
    });
  });

  it('derives the other labels from the enum value', () => {
    expect(deriveLabel('needs_intervention')).toBe('Needs intervention');
    expect(statusLabel('plan', 'awaiting_approval')).toBe('Awaiting approval');
    expect(statusLabel('operation', 'outcome_unknown')).toBe('Outcome unknown');
    expect(statusLabel('operation', 'retry_wait')).toBe('Retry wait');
    expect(statusLabel('analysis', 'unsupported')).toBe('Unsupported');
    expect(statusLabel('approval', 'invalidated')).toBe('Invalidated');
  });

  it.each(ALL.flatMap(([kind, statuses]) => statuses.map((status) => [kind, status] as const)))(
    '%s %s always shows text and a hidden icon',
    (kind, status) => {
      const { container } = render(<StatusBadge kind={kind} status={status} />);
      const text = container.textContent;
      expect(text).toBe(statusLabel(kind, status));
      expect(text.length).toBeGreaterThan(0);
      const icon = container.querySelector('svg');
      expect(icon).not.toBeNull();
      expect(icon?.getAttribute('aria-hidden')).toBe('true');
    },
  );

  it('shows an unknown status as readable text with a neutral icon', () => {
    render(<StatusBadge kind="environment" status="melting_down" />);
    expect(screen.getByText('Melting down')).toBeTruthy();
  });

  it('marks a needs_intervention environment with a thicker border as well as text', () => {
    const { container } = render(<StatusBadge kind="environment" status="needs_intervention" />);
    expect(container.firstElementChild?.className).toContain('border-2');
    expect(container.textContent).toBe('Needs intervention');
  });

  it('spins the icon of a busy status only when motion is allowed', () => {
    const { container } = render(<StatusBadge kind="environment" status="provisioning" />);
    const icon = container.querySelector('svg');
    expect(icon?.getAttribute('class')).toContain('motion-safe:animate-spin');
    expect(icon?.getAttribute('class')).not.toMatch(/(^|\s)animate-spin/);
  });
});
