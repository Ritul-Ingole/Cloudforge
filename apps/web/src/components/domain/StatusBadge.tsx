import type {
  AnalysisStatus,
  ApprovalStatus,
  EnvironmentStatus,
  OperationStatus,
  PlanStatus,
} from '@cloudforge/contracts';
import {
  Ban,
  CheckCircle2,
  CircleAlert,
  CircleDashed,
  CircleHelp,
  Clock,
  Loader2,
  OctagonAlert,
  TriangleAlert,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Badge } from '../ui/badge';
import { cn } from '../ui/cn';

type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';
type Entry = { label: string; tone: Tone; busy?: boolean };

/** "needs_intervention" becomes "Needs intervention". Used where the pack defines no label. */
export function deriveLabel(status: string): string {
  const text = status.replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const entry = (status: string, tone: Tone, busy = false): Entry => ({
  label: deriveLabel(status),
  tone,
  ...(busy ? { busy } : {}),
});

/** Environment labels exactly as STATE_MACHINES section 8. */
const ENVIRONMENT: Record<EnvironmentStatus, Entry> = {
  pending: { label: 'Not deployed', tone: 'neutral' },
  provisioning: { label: 'Provisioning', tone: 'info', busy: true },
  updating: { label: 'Updating', tone: 'info', busy: true },
  ready: { label: 'Ready', tone: 'success' },
  degraded: { label: 'Degraded', tone: 'warning' },
  failed: { label: 'Failed', tone: 'danger' },
  deleting: { label: 'Deleting', tone: 'info', busy: true },
  deleted: { label: 'Deleted', tone: 'neutral' },
  needs_intervention: { label: 'Needs intervention', tone: 'danger' },
};

// The pack defines no labels for the other kinds (CF-057 pack gap): labels come from the enum values.
const PLAN: Record<PlanStatus, Entry> = {
  rejected: entry('rejected', 'danger'),
  compiled: entry('compiled', 'neutral'),
  preparing: entry('preparing', 'info', true),
  awaiting_approval: entry('awaiting_approval', 'warning'),
  approved: entry('approved', 'info'),
  applying: entry('applying', 'info', true),
  applied: entry('applied', 'success'),
  failed: entry('failed', 'danger'),
  superseded: entry('superseded', 'neutral'),
  expired: entry('expired', 'neutral'),
  cancelled: entry('cancelled', 'neutral'),
};

const OPERATION: Record<OperationStatus, Entry> = {
  queued: entry('queued', 'neutral'),
  running: entry('running', 'info', true),
  retry_wait: entry('retry_wait', 'warning'),
  cancel_requested: entry('cancel_requested', 'warning'),
  succeeded: entry('succeeded', 'success'),
  failed: entry('failed', 'danger'),
  cancelled: entry('cancelled', 'neutral'),
  outcome_unknown: entry('outcome_unknown', 'danger'),
};

const APPROVAL: Record<ApprovalStatus, Entry> = {
  active: entry('active', 'success'),
  consumed: entry('consumed', 'neutral'),
  expired: entry('expired', 'neutral'),
  revoked: entry('revoked', 'neutral'),
  invalidated: entry('invalidated', 'warning'),
};

const ANALYSIS: Record<AnalysisStatus, Entry> = {
  queued: entry('queued', 'neutral'),
  running: entry('running', 'info', true),
  succeeded: entry('succeeded', 'success'),
  unsupported: entry('unsupported', 'warning'),
  failed: entry('failed', 'danger'),
};

export type StatusKind = 'environment' | 'plan' | 'operation' | 'approval' | 'analysis';

const TABLES: Record<StatusKind, Record<string, Entry>> = {
  environment: ENVIRONMENT,
  plan: PLAN,
  operation: OPERATION,
  approval: APPROVAL,
  analysis: ANALYSIS,
};

const ICONS: Record<Tone, LucideIcon> = {
  neutral: CircleDashed,
  info: Clock,
  success: CheckCircle2,
  warning: TriangleAlert,
  danger: CircleAlert,
};

/** The text a badge shows for a status. */
export function statusLabel(kind: StatusKind, status: string): string {
  return TABLES[kind][status]?.label ?? deriveLabel(status);
}

/**
 * A status as icon plus text: color alone never carries the state (FRONTEND.md section 8). Statuses that are
 * still changing show a spinning icon, except under `prefers-reduced-motion`.
 */
export function StatusBadge({
  kind,
  status,
  className,
}: {
  kind: StatusKind;
  status: string;
  className?: string;
}) {
  const known = TABLES[kind][status];
  const tone: Tone = known?.tone ?? 'neutral';
  const Icon: LucideIcon = known === undefined ? CircleHelp : known.busy ? Loader2 : ICONS[tone];
  const needsIntervention = kind === 'environment' && status === 'needs_intervention';
  return (
    <Badge variant={tone} className={cn(needsIntervention ? 'border-2' : '', className)}>
      {needsIntervention ? (
        <OctagonAlert aria-hidden="true" className="size-3" />
      ) : known?.tone === 'neutral' && status === 'cancelled' ? (
        <Ban aria-hidden="true" className="size-3" />
      ) : (
        <Icon
          aria-hidden="true"
          className={cn('size-3', known?.busy === true ? 'motion-safe:animate-spin' : '')}
        />
      )}
      {statusLabel(kind, status)}
    </Badge>
  );
}
