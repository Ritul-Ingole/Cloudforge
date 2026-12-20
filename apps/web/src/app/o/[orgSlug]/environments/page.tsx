'use client';

import type { EnvironmentDto, EnvironmentStatus, TargetDto, TargetKind } from '@cloudforge/contracts';
import { ENVIRONMENT_STATUSES } from '@cloudforge/contracts';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Box, Cloud, Container } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { CostBadge } from '../../../../components/domain/CostBadge';
import { ExpiryCountdown } from '../../../../components/domain/ExpiryCountdown';
import { StatusBadge, statusLabel } from '../../../../components/domain/StatusBadge';
import { ForbiddenState, QueryBoundary } from '../../../../components/settings/SectionState';
import { buttonVariants } from '../../../../components/ui/button';
import { Checkbox } from '../../../../components/ui/Checkbox';
import { EmptyState } from '../../../../components/ui/empty-state';
import { Input } from '../../../../components/ui/input';
import { LoadMore } from '../../../../components/ui/LoadMore';
import { Select } from '../../../../components/ui/select';
import { Skeleton } from '../../../../components/ui/skeleton';
import { Table, TableHead, Td, Th, Tr } from '../../../../components/ui/Table';
import { Timestamp } from '../../../../components/ui/timestamp';
import { useApi } from '../../../../lib/api';
import { NO_FILTERS, parseFilters, serializeFilters, toListQuery } from '../../../../lib/environment-filters';
import type { EnvironmentFilters } from '../../../../lib/environment-filters';
import { roleCan, useOrg } from '../../../../lib/org-context';
import { qk } from '../../../../lib/query-keys';

const KIND_ICON = { simulated: Box, local_docker: Container, aws: Cloud } as const;
const KIND_LABEL: Record<TargetKind, string> = {
  simulated: 'Simulated',
  local_docker: 'Local Docker',
  aws: 'AWS',
};

function refText(env: EnvironmentDto): string {
  if (env.ref.type === 'pull_request') return `PR #${String(env.ref.pullRequestNumber ?? env.ref.name)}`;
  if (env.ref.type === 'commit') return env.ref.name.slice(0, 7);
  return env.ref.name;
}

/** Keys that open the search box must not steal text the user is typing. */
function isTextTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) ||
    target.closest('.cm-editor') !== null
  );
}

function FilterBar({
  filters,
  projects,
  targets,
  searchRef,
  onChange,
}: {
  filters: EnvironmentFilters;
  projects: { id: string; name: string }[];
  targets: Pick<TargetDto, 'id' | 'name'>[];
  searchRef: RefObject<HTMLInputElement | null>;
  onChange: (next: EnvironmentFilters) => void;
}) {
  // Typing is held locally and committed to the URL after a pause, so every key does not reload the list.
  const [text, setText] = useState(filters.q);
  const [seen, setSeen] = useState(filters.q);
  if (seen !== filters.q) {
    setSeen(filters.q);
    setText(filters.q);
  }
  useEffect(() => {
    if (text.trim() === filters.q) return;
    const timer = setTimeout(() => {
      onChange({ ...filters, q: text.trim().slice(0, 32) });
    }, 300);
    return () => {
      clearTimeout(timer);
    };
  }, [text, filters, onChange]);
  return (
    <form
      role="search"
      aria-label="Filter environments"
      className="flex flex-wrap items-end gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        onChange({ ...filters, q: text.trim().slice(0, 32) });
      }}
    >
      <div className="flex flex-col gap-1">
        <label htmlFor="env-search" className="font-medium">
          Search by name <span className="text-sm text-text-muted">(press / to focus)</span>
        </label>
        <Input
          id="env-search"
          ref={searchRef}
          type="search"
          maxLength={32}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
          }}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="env-project" className="font-medium">
          Project
        </label>
        <Select
          id="env-project"
          value={filters.projectId ?? ''}
          onChange={(event) => {
            onChange({ ...filters, projectId: event.target.value === '' ? null : event.target.value });
          }}
        >
          <option value="">All projects</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="env-target" className="font-medium">
          Target
        </label>
        <Select
          id="env-target"
          value={filters.targetId ?? ''}
          onChange={(event) => {
            onChange({ ...filters, targetId: event.target.value === '' ? null : event.target.value });
          }}
        >
          <option value="">All targets</option>
          {targets.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </Select>
      </div>
      <fieldset className="flex flex-col gap-1">
        <legend className="font-medium">Status</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {ENVIRONMENT_STATUSES.map((status: EnvironmentStatus) => (
            <Checkbox
              key={status}
              label={statusLabel('environment', status)}
              checked={filters.status.includes(status)}
              onCheckedChange={(checked) => {
                const next = checked
                  ? [...filters.status, status]
                  : filters.status.filter((s) => s !== status);
                onChange({ ...filters, status: [...new Set(next)].sort() });
              }}
            />
          ))}
        </div>
      </fieldset>
      <Checkbox
        label="Show deleted"
        checked={filters.includeDeleted}
        onCheckedChange={(checked) => {
          onChange({ ...filters, includeDeleted: checked });
        }}
      />
    </form>
  );
}

function EnvironmentsList() {
  const org = useOrg();
  const api = useApi();
  const router = useRouter();
  const search = useSearchParams();
  const searchRef = useRef<HTMLInputElement>(null);
  const canRead = roleCan(org.role, 'environments.read');
  const canCreate = roleCan(org.role, 'environments.create');
  const filters = useMemo(() => parseFilters(new URLSearchParams(search.toString())), [search]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || isTextTarget(event.target))
        return;
      event.preventDefault();
      searchRef.current?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  const environments = useInfiniteQuery({
    queryKey: qk.environments(org.orgId, filters),
    queryFn: ({ pageParam }) =>
      api.client.listEnvironments(org.orgId, { ...toListQuery(filters), limit: 50, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: canRead,
  });
  const projects = useQuery({
    queryKey: qk.projects(org.orgId),
    queryFn: () => api.client.listProjects(org.orgId, { limit: 100 }),
    enabled: canRead,
  });
  const targets = useQuery({
    queryKey: qk.targets(org.orgId),
    queryFn: () => api.client.listTargets(org.orgId),
    enabled: canRead,
    retry: false,
  });
  const projectNames = new Map((projects.data?.items ?? []).map((p) => [p.id, p.name]));

  if (!canRead) return <ForbiddenState />;
  const anyFilter = serializeFilters(filters) !== serializeFilters(NO_FILTERS);
  const rows = environments.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Environments</h1>
        {canCreate ? (
          <Link className={buttonVariants()} href={`/o/${org.slug}/environments/new`}>
            New environment
          </Link>
        ) : null}
      </div>
      <FilterBar
        filters={filters}
        projects={projects.data?.items ?? []}
        targets={targets.data ?? []}
        searchRef={searchRef}
        onChange={(next) => {
          router.replace(`/o/${org.slug}/environments${serializeFilters(next)}`);
        }}
      />
      <QueryBoundary query={environments}>
        {() =>
          rows.length === 0 ? (
            <EmptyState
              title={anyFilter ? 'No environments match these filters' : 'No environments yet'}
              description={
                anyFilter
                  ? 'Change or clear the filters to see more.'
                  : 'Create an environment from a spec to see it here.'
              }
            />
          ) : (
            <>
              <Table caption="Environments">
                <TableHead>
                  <Th>Name</Th>
                  <Th>Status</Th>
                  <Th>Project</Th>
                  <Th>Target</Th>
                  <Th>Ref</Th>
                  <Th>Expires</Th>
                  <Th>Cost</Th>
                  <Th>Updated</Th>
                </TableHead>
                <tbody>
                  {rows.map((env) => {
                    const Icon = KIND_ICON[env.target.kind];
                    return (
                      <Tr key={env.id}>
                        <th scope="row" className="px-3 py-2 text-left font-medium">
                          <Link className="underline" href={`/o/${org.slug}/environments/${env.id}`}>
                            {env.name}
                          </Link>
                        </th>
                        <Td>
                          <StatusBadge kind="environment" status={env.status} />
                        </Td>
                        <Td>{projectNames.get(env.projectId) ?? 'Unknown project'}</Td>
                        <Td>
                          <span className="flex items-center gap-1">
                            <Icon aria-hidden="true" className="size-4" />
                            <span>{env.target.name}</span>
                            <span className="sr-only">({KIND_LABEL[env.target.kind]})</span>
                          </span>
                        </Td>
                        <Td className="font-mono text-sm">{refText(env)}</Td>
                        <Td>
                          <ExpiryCountdown expiresAt={env.expiresAt} status={env.status} />
                        </Td>
                        <Td>
                          <CostBadge cost={env.cost} />
                        </Td>
                        <Td>
                          <Timestamp value={env.updatedAt} />
                        </Td>
                      </Tr>
                    );
                  })}
                </tbody>
              </Table>
              <LoadMore
                hasMore={environments.hasNextPage}
                loading={environments.isFetchingNextPage}
                onLoadMore={() => {
                  void environments.fetchNextPage();
                }}
              />
            </>
          )
        }
      </QueryBoundary>
    </div>
  );
}

/** S-11. The filters are in the URL, so `useSearchParams` needs a Suspense boundary in a prerendered route. */
export default function EnvironmentsPage() {
  return (
    <Suspense fallback={<Skeleton className="h-40 w-full" />}>
      <EnvironmentsList />
    </Suspense>
  );
}
