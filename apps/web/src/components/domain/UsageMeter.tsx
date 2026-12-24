import type { AiUsageDto } from '@cloudforge/contracts';

/** "N of 20 requests this hour" (S-10). The count is the current UTC hour of the organization. */
export function UsageMeter({ usage }: { usage: AiUsageDto }) {
  return (
    <p className="text-sm text-text-muted">
      {String(usage.requests)} of {String(usage.limits.requestsPerHour)} requests this hour
    </p>
  );
}
