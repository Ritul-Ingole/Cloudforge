import { Banner } from '../ui/banner';
import { CopyButton } from '../ui/copy-button';

/**
 * A secret the server shows exactly once (API key, invitation link). The value comes from a
 * mutation result and is passed in as a prop: nothing here stores it.
 */
export function OneTimeSecret({ label, value, notice }: { label: string; value: string; notice: string }) {
  return (
    <div className="flex flex-col gap-2">
      <Banner variant="warning" title={notice} />
      <p className="text-sm text-text-muted">{label}</p>
      <code className="block break-all rounded-md border border-border bg-surface-2 p-2 font-mono text-sm">
        {value}
      </code>
      <div>
        <CopyButton value={value} label={`Copy ${label.toLowerCase()}`} />
      </div>
    </div>
  );
}
