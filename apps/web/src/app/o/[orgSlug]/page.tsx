'use client';

import { Badge } from '../../../components/ui/badge';
import { EmptyState } from '../../../components/ui/empty-state';
import { useOrg } from '../../../lib/org-context';

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={`card-${title}`} className="rounded-md border border-border bg-surface">
      <h2 id={`card-${title}`} className="border-b border-border px-4 py-3 text-md font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

/**
 * S-04. The environment, operation and project lists arrive with later tasks, so every card shows an
 * honest empty state instead of zeros that would look like real data.
 */
export default function OrganizationOverviewPage() {
  const org = useOrg();
  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center gap-3">
        <h1 className="text-2xl font-semibold">{org.name}</h1>
        <Badge>{org.role}</Badge>
      </div>
      <Card title="Get started">
        <ol className="flex flex-wrap gap-x-6 gap-y-1 px-4 py-3">
          <li>1 Connect a repository</li>
          <li>2 Analyze</li>
          <li>3 Create an environment</li>
        </ol>
      </Card>
      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Environments">
          <EmptyState
            title="No environments yet"
            description="Environments appear here once a project has been analyzed."
          />
        </Card>
        <Card title="Recent operations">
          <EmptyState title="No operations yet" description="Analyses, plans and applies show up here." />
        </Card>
        <Card title="Projects">
          <EmptyState
            title="No projects yet"
            description="Connect a repository to create the first project."
          />
        </Card>
      </div>
    </div>
  );
}
