import type { EnvironmentStatus } from '@cloudforge/contracts';

/**
 * Label and badge tone of each environment status.
 *
 * @see docs/specs/STATE_MACHINES.md#8-user-visible-labels
 */
export const STATUS_LABELS: Record<
  EnvironmentStatus,
  { label: string; tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger' }
> = {
  pending: { label: 'Not deployed', tone: 'neutral' },
  provisioning: { label: 'Provisioning', tone: 'info' },
  updating: { label: 'Updating', tone: 'info' },
  ready: { label: 'Ready', tone: 'success' },
  degraded: { label: 'Degraded', tone: 'warning' },
  failed: { label: 'Failed', tone: 'danger' },
  deleting: { label: 'Deleting', tone: 'info' },
  deleted: { label: 'Deleted', tone: 'neutral' },
  needs_intervention: { label: 'Needs intervention', tone: 'danger' },
};
