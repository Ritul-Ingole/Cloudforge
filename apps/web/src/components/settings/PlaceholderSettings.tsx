import { EmptyState } from '../ui/empty-state';

/** GitHub and webhooks arrive with CF-031 and CF-075. */
export function PlaceholderSettings({ title }: { title: string }) {
  return (
    <section aria-labelledby="placeholder-heading" className="flex flex-col gap-3">
      <h2 id="placeholder-heading" className="text-xl font-semibold">
        {title}
      </h2>
      <EmptyState title="Available after setup" description="This section is not available yet." />
    </section>
  );
}
