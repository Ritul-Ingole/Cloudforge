'use client';

import { formatUsd } from '../../lib/plan-document';
import type { CostStatus } from '../../lib/plan-document';
import { Tooltip } from '../ui/tooltip';

type CostLike = { status: CostStatus; hourlyUsd: string | null };

const UNKNOWN_HELP =
  'At least one price is unknown, so no total is shown. An unknown cost is never counted as $0.';

/** The text of a cost, by its status. Pure, so it is tested for every status. */
export function costText(cost: CostLike | null): { text: string; unknown: boolean } {
  if (cost === null) return { text: '—', unknown: false };
  const { status, hourlyUsd } = cost;
  if (status === 'partial' || status === 'unknown' || hourlyUsd === null) {
    return { text: 'Unknown', unknown: true };
  }
  const amount = formatUsd(hourlyUsd);
  if (status === 'exact') {
    return { text: amount === '$0.00' ? '$0.00 (local)' : `${amount}/h`, unknown: false };
  }
  if (status === 'provisional') return { text: `≈ ${amount}/h · provisional`, unknown: false };
  return { text: `${amount}/h`, unknown: false };
}

/**
 * Cost per hour of a plan or environment (FRONTEND.md section 5). `exact` is "$0.00 (local)", `estimated` "$0.04/h",
 * `provisional` "≈ $0.04/h · provisional", `partial` and `unknown` "Unknown" with an explanation, and no cost at all
 * is "—". An unknown cost is never shown as $0.
 */
export function CostBadge({ cost }: { cost: CostLike | null }) {
  const { text, unknown } = costText(cost);
  if (!unknown) return <span>{text}</span>;
  return (
    <Tooltip content={UNKNOWN_HELP}>
      <span tabIndex={0} aria-label={`Cost unknown. ${UNKNOWN_HELP}`} className="underline decoration-dotted">
        {text}
      </span>
    </Tooltip>
  );
}
