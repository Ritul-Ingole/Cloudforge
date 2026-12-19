'use client';

import type { ProjectDto, RepositoryDto } from '@cloudforge/contracts';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { ConnectionLabel } from '../../../../components/domain/ConnectionLabel';
import { StatusBadge } from '../../../../components/domain/StatusBadge';
import { QueryBoundary, ForbiddenState } from '../../../../components/settings/SectionState';
import { buttonVariants } from '../../../../components/ui/button';
import { EmptyState } from '../../../../components/ui/empty-state';
import { LoadMore } from '../../../../components/ui/LoadMore';
import { Table, TableHead, Td, Th, Tr } from '../../../../components/ui/Table';
import { Timestamp } from '../../../../components/ui/timestamp';
import { useApi } from '../../../../lib/api';
import { roleCan, useOrg } from '../../../../lib/org-context';
import { qk } from '../../../../lib/query-keys';
import { fetchAllRepositories } from '../../../../lib/repositories';

function ProjectRow({
  project,
  repository,
  slug,
}: {
  project: ProjectDto;
  repository: RepositoryDto | undefined;
  slug: string;
}) {
  return (
    <Tr>
      <th scope="row" className="px-3 py-2 text-left font-medium">
        <Link className="underline" href={`/o/${slug}/projects/${project.id}`}>
          {project.name}
        </Link>
      </th>
      <Td>
        {repository === undefined ? (
          <span className="text-text-muted">Unknown repository</span>
        ) : (
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-sm">{repository.fullName}</span>
            <ConnectionLabel label={repository.connectionLabel} />
          </span>
        )}
      </Td>
      <Td className="font-mono text-sm">{project.rootPath}</Td>
      <Td>
        {project.latestAnalysis === null ? (
          <span className="text-text-muted">Not analyzed yet</span>
        ) : (
          <StatusBadge kind="analysis" status={project.latestAnalysis.status} />
        )}
      </Td>
      <Td>
        <Timestamp value={project.createdAt} />
      </Td>
    </Tr>
  );
}

/** S-05. Projects with the connection of their repository and the status of the latest analysis. */
export default function ProjectsPage() {
  const org = useOrg();
  const api = useApi();
  const canRead = roleCan(org.role, 'projects.read');
  const canWrite = roleCan(org.role, 'projects.write');
  const projects = useInfiniteQuery({
    queryKey: [...qk.projects(org.orgId), 'list'],
    queryFn: ({ pageParam }) => api.client.listProjects(org.orgId, { limit: 50, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: canRead,
  });
  const repositories = useQuery({
    queryKey: qk.repositories(org.orgId),
    queryFn: () => fetchAllRepositories(api.client, org.orgId),
    enabled: canRead,
  });
  const header = (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-semibold">Projects</h1>
      {canWrite ? (
        <Link href={`/o/${org.slug}/projects/new`} className={buttonVariants()}>
          New project
        </Link>
      ) : null}
    </div>
  );
  if (!canRead) {
    return (
      <div className="flex flex-col gap-4">
        {header}
        <ForbiddenState />
      </div>
    );
  }
  const repoById = new Map((repositories.data ?? []).map((r) => [r.id, r]));
  const items = projects.data?.pages.flatMap((p) => p.items);
  return (
    <div className="flex flex-col gap-4">
      {header}
      <QueryBoundary
        query={{
          isPending: projects.isPending,
          error: projects.error,
          data: items,
          refetch: () => projects.refetch(),
        }}
      >
        {(list) =>
          list.length === 0 ? (
            <EmptyState
              title="No projects yet"
              description="Connect a repository and analyze it to create the first project."
              action={
                canWrite ? (
                  <Link href={`/o/${org.slug}/projects/new`} className={buttonVariants()}>
                    New project
                  </Link>
                ) : undefined
              }
            />
          ) : (
            <>
              <Table caption="Projects">
                <TableHead>
                  <Th>Name</Th>
                  <Th>Repository</Th>
                  <Th>Root path</Th>
                  <Th>Latest analysis</Th>
                  <Th>Created</Th>
                </TableHead>
                <tbody>
                  {list.map((project) => (
                    <ProjectRow
                      key={project.id}
                      project={project}
                      repository={repoById.get(project.repositoryId)}
                      slug={org.slug}
                    />
                  ))}
                </tbody>
              </Table>
              <LoadMore
                hasMore={projects.hasNextPage}
                loading={projects.isFetchingNextPage}
                onLoadMore={() => {
                  void projects.fetchNextPage();
                }}
              />
            </>
          )
        }
      </QueryBoundary>
    </div>
  );
}
