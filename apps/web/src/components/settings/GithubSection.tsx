'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { useApi } from '../../lib/api';
import { navigateToExternal } from '../../lib/navigate';
import { useOrg } from '../../lib/org-context';
import { qk } from '../../lib/query-keys';
import { PermissionGate } from '../domain/PermissionGate';
import { Badge } from '../ui/badge';
import { Banner } from '../ui/banner';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { Skeleton } from '../ui/skeleton';
import { Table, TableHead, Td, Th, Tr } from '../ui/Table';
import { Timestamp } from '../ui/timestamp';
import { MutationError, QueryBoundary } from './SectionState';

export const GITHUB_DISABLED_TEXT = 'GitHub App is not configured for this deployment.';

function InstallButton({ onRefused }: { onRefused: (refused: boolean) => void }) {
  const org = useOrg();
  const api = useApi();
  const link = useMutation({
    mutationFn: () => api.client.createGithubInstallLink(org.orgId),
    onSuccess: (data) => {
      onRefused(!navigateToExternal(data.installUrl));
    },
  });
  return (
    <div className="flex flex-col gap-2">
      <div>
        <Button
          onClick={() => {
            onRefused(false);
            link.mutate();
          }}
          disabled={link.isPending}
        >
          {link.isPending ? 'Opening GitHub…' : 'Install GitHub App'}
        </Button>
      </div>
      <MutationError error={link.error} />
    </div>
  );
}

function Installations() {
  const org = useOrg();
  const api = useApi();
  const query = useQuery({
    queryKey: qk.githubInstallations(org.orgId),
    queryFn: () => api.client.listGithubInstallations(org.orgId),
  });
  return (
    <QueryBoundary query={query}>
      {(items) =>
        items.length === 0 ? (
          <EmptyState
            title="No installations yet"
            description="Install the GitHub App on an account or organization to choose repositories from it."
          />
        ) : (
          <Table caption="GitHub App installations">
            <TableHead>
              <Th>Account</Th>
              <Th>Type</Th>
              <Th>Repositories</Th>
              <Th>Status</Th>
            </TableHead>
            <tbody>
              {items.map((item) => (
                <Tr key={item.id}>
                  <th scope="row" className="px-3 py-2 text-left font-medium">
                    {item.accountLogin}
                  </th>
                  <Td>{item.accountType}</Td>
                  <Td>{item.repositorySelection === 'all' ? 'All repositories' : 'Selected repositories'}</Td>
                  <Td>
                    {item.suspendedAt === null ? (
                      <Badge variant="success">Active</Badge>
                    ) : (
                      <span className="flex items-center gap-1">
                        <Badge variant="warning">Suspended</Badge>
                        <Timestamp value={item.suspendedAt} />
                      </span>
                    )}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )
      }
    </QueryBoundary>
  );
}

function GithubSectionContent() {
  const api = useApi();
  const params = useSearchParams();
  const app = useQuery({ queryKey: qk.githubApp, queryFn: () => api.client.getGithubApp() });
  const [refused, setRefused] = useState(false);
  return (
    <section aria-labelledby="github-heading" className="flex flex-col gap-4">
      <h2 id="github-heading" className="text-xl font-semibold">
        GitHub
      </h2>
      {params.get('installed') === '1' ? (
        <Banner variant="info" title="GitHub App installed">
          <p>The installation is connected. Choose its repositories when you create a project.</p>
        </Banner>
      ) : null}
      <QueryBoundary query={app}>
        {(info) =>
          !info.enabled ? (
            <p>{GITHUB_DISABLED_TEXT}</p>
          ) : (
            <>
              {refused ? (
                <Banner variant="danger" title="The install link was refused">
                  <p>It is not a secure GitHub address, so it was not opened.</p>
                </Banner>
              ) : null}
              <PermissionGate permission="github.manage">
                <InstallButton onRefused={setRefused} />
              </PermissionGate>
              <Installations />
            </>
          )
        }
      </QueryBoundary>
    </section>
  );
}

/** S-16 `github`: install link, installations, and the `?installed=1` banner. */
export function GithubSection() {
  return (
    <Suspense fallback={<Skeleton className="h-24 w-full" />}>
      <GithubSectionContent />
    </Suspense>
  );
}
