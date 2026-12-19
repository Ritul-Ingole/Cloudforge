'use client';

import type { EnvironmentDto, EnvironmentStatus, OperationDto, ProjectDto } from '@cloudforge/contracts';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { StatusBadge, deriveLabel } from '../../../components/domain/StatusBadge';
import { QueryBoundary } from '../../../components/settings/SectionState';
import { Badge } from '../../../components/ui/badge';
import { EmptyState } from '../../../components/ui/empty-state';
import { Table, TableHead, Td, Th, Tr } from '../../../components/ui/Table';
import { Timestamp } from '../../../components/ui/timestamp';
import { useApi } from '../../../lib/api';
import { formatDuration } from '../../../lib/format';
import { roleCan, useOrg } from '../../../lib/org-context';
import type { UiPermission } from '../../../lib/org-context';
import { qk } from '../../../lib/query-keys';

const ENV_LIMIT = 10;
const OPERATION_LIMIT = 10;
const PROJECT_LIMIT = 5;

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={`card-${title}`} className="rounded-md border border-border bg-surface">
      <h2 id={`card-${title}`} className="border-b border-border px-4 py-3 text-md font-semibold">
        {title}
      </h2>
      <div className="p-4">{children}</div>
    </section>
  );
}

function NotAllowed({ what }: { what: string }) {
  return <p className="text-text-muted">You don&apos;t have permission to see {what}.</p>;
}

const GROUPS: { label: string; statuses: readonly EnvironmentStatus[] }[] = [
  { label: 'Ready', statuses: ['ready'] },
  { label: 'In progress', statuses: ['provisioning', 'updating', 'deleting'] },
  { label: 'Failed or needs intervention', statuses: ['failed', 'needs_intervention'] },
  { label: 'Other (not deployed, degraded)', statuses: ['pending', 'degraded'] },
];

function EnvironmentsCard({ page }: { page: { items: EnvironmentDto[]; nextCursor: string | null } }) {
  if (page.items.length === 0) {
    return (
      <EmptyState
        title="No environments yet"
        description="Environments appear here once a project has been analyzed."
      />
    );
  }
  const partial = page.nextCursor !== null;
  return (
    <div className="flex flex-col gap-3">
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1">
        {GROUPS.map((group) => {
          const count = page.items.filter((e) => group.statuses.includes(e.status)).length;
          if (group.label.startsWith('Other') && count === 0) return null;
          return (
            <div key={group.label} className="contents">
              <dt>{group.label}</dt>
              <dd className="font-semibold">{count}</dd>
            </div>
          );
        })}
      </dl>
      {partial ? (
        <p className="text-sm text-text-muted">
          Counts cover the latest {String(ENV_LIMIT)} environments, not all of them.
        </p>
      ) : null}
    </div>
  );
}

function OperationsCard({
  page,
  envNames,
}: {
  page: { items: OperationDto[]; nextCursor: string | null };
  envNames: Map<string, string>;
}) {
  if (page.items.length === 0) {
    return <EmptyState title="No operations yet" description="Analyses, plans and applies show up here." />;
  }
  return (
    <div className="flex flex-col gap-2">
      <Table caption="Recent operations">
        <TableHead>
          <Th>Type</Th>
          <Th>Status</Th>
          <Th>Environment</Th>
          <Th>Started</Th>
          <Th>Duration</Th>
        </TableHead>
        <tbody>
          {page.items.map((op) => (
            <Tr key={op.id}>
              <th scope="row" className="px-3 py-2 text-left font-medium">
                {deriveLabel(op.type)}
              </th>
              <Td>
                <StatusBadge kind="operation" status={op.status} />
              </Td>
              <Td>
                {op.environmentId === null ? (
                  <span className="text-text-muted">None</span>
                ) : (
                  (envNames.get(op.environmentId) ?? (
                    <code className="font-mono text-sm">{op.environmentId.slice(0, 8)}</code>
                  ))
                )}
              </Td>
              <Td>{op.startedAt === null ? 'Not started' : <Timestamp value={op.startedAt} />}</Td>
              <Td>{formatDuration(op.startedAt, op.finishedAt) ?? 'Not finished'}</Td>
            </Tr>
          ))}
        </tbody>
      </Table>
      {page.nextCursor !== null ? (
        <p className="text-sm text-text-muted">Showing the latest {String(OPERATION_LIMIT)} operations.</p>
      ) : null}
    </div>
  );
}

function ProjectsCard({
  page,
  slug,
}: {
  page: { items: ProjectDto[]; nextCursor: string | null };
  slug: string;
}) {
  if (page.items.length === 0) {
    return (
      <EmptyState title="No projects yet" description="Connect a repository to create the first project." />
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <ul className="flex flex-col gap-1">
        {page.items.map((project) => (
          <li key={project.id} className="flex items-center justify-between gap-2">
            <Link className="underline" href={`/o/${slug}/projects/${project.id}`}>
              {project.name}
            </Link>
            {project.latestAnalysis === null ? (
              <span className="text-sm text-text-muted">Not analyzed yet</span>
            ) : (
              <StatusBadge kind="analysis" status={project.latestAnalysis.status} />
            )}
          </li>
        ))}
      </ul>
      {page.nextCursor !== null ? (
        <p className="text-sm text-text-muted">
          Showing {String(PROJECT_LIMIT)} projects.{' '}
          <Link className="underline" href={`/o/${slug}/projects`}>
            See all projects
          </Link>
        </p>
      ) : null}
    </div>
  );
}

/**
 * S-04. Counts and lists come from the first page of each list (10 environments, 10 operations, 5 projects).
 * When a list has more than was loaded the card says so, and a list that was not loaded shows no number at all.
 */
export default function OrganizationOverviewPage() {
  const org = useOrg();
  const api = useApi();
  const can = (permission: UiPermission) => roleCan(org.role, permission);
  const environments = useQuery({
    queryKey: qk.environments(org.orgId, { overview: true, limit: ENV_LIMIT }),
    queryFn: () => api.client.listEnvironments(org.orgId, { limit: ENV_LIMIT, sort: '-createdAt' }),
    enabled: can('environments.read'),
  });
  const operations = useQuery({
    queryKey: qk.operations(org.orgId, { overview: true, limit: OPERATION_LIMIT }),
    queryFn: () => api.client.listOperations(org.orgId, { limit: OPERATION_LIMIT }),
    enabled: can('operations.read'),
  });
  const projects = useQuery({
    queryKey: [...qk.projects(org.orgId), 'overview'],
    queryFn: () => api.client.listProjects(org.orgId, { limit: PROJECT_LIMIT }),
    enabled: can('projects.read'),
  });
  const envNames = new Map((environments.data?.items ?? []).map((e) => [e.id, e.name]));
  const orgIsEmpty =
    environments.data?.items.length === 0 &&
    operations.data?.items.length === 0 &&
    projects.data?.items.length === 0;
  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center gap-3">
        <h1 className="text-2xl font-semibold">{org.name}</h1>
        <Badge>{org.role}</Badge>
      </div>
      {orgIsEmpty ? (
        <section aria-labelledby="card-start" className="rounded-md border border-border bg-surface">
          <h2 id="card-start" className="border-b border-border px-4 py-3 text-md font-semibold">
            Get started
          </h2>
          <ol className="flex flex-wrap gap-x-6 gap-y-1 px-4 py-3">
            <li>1 Connect a repository</li>
            <li>2 Analyze</li>
            <li>3 Create an environment</li>
          </ol>
        </section>
      ) : null}
      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Environments">
          {can('environments.read') ? (
            <QueryBoundary query={environments}>{(page) => <EnvironmentsCard page={page} />}</QueryBoundary>
          ) : (
            <NotAllowed what="environments" />
          )}
        </Card>
        <Card title="Recent operations">
          {can('operations.read') ? (
            <QueryBoundary query={operations}>
              {(page) => <OperationsCard page={page} envNames={envNames} />}
            </QueryBoundary>
          ) : (
            <NotAllowed what="operations" />
          )}
        </Card>
        <Card title="Projects">
          {can('projects.read') ? (
            <QueryBoundary query={projects}>
              {(page) => <ProjectsCard page={page} slug={org.slug} />}
            </QueryBoundary>
          ) : (
            <NotAllowed what="projects" />
          )}
        </Card>
      </div>
    </div>
  );
}
