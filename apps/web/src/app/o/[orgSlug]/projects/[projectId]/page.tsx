'use client';

import type { AnalysisDto, OperationDto, ProjectDto } from '@cloudforge/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import type { SyntheticEvent } from 'react';
import { AnalysisBody } from '../../../../../components/domain/AnalysisBody';
import { AnalysisProgress } from '../../../../../components/domain/AnalysisProgress';
import { ConnectionLabel } from '../../../../../components/domain/ConnectionLabel';
import { OverridesDrawer } from '../../../../../components/domain/OverridesDrawer';
import { StatusBadge } from '../../../../../components/domain/StatusBadge';
import {
  ForbiddenState,
  MutationError,
  QueryBoundary,
} from '../../../../../components/settings/SectionState';
import { Badge } from '../../../../../components/ui/badge';
import { Button, buttonVariants } from '../../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../../components/ui/dialog';
import { EmptyState } from '../../../../../components/ui/empty-state';
import { Input } from '../../../../../components/ui/input';
import { KeyValueList } from '../../../../../components/ui/KeyValueList';
import { Skeleton } from '../../../../../components/ui/skeleton';
import { Table, TableHead, Td, Th, Tr } from '../../../../../components/ui/Table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../../../components/ui/Tabs';
import { Timestamp } from '../../../../../components/ui/timestamp';
import { useToast } from '../../../../../components/ui/toast';
import { useApi } from '../../../../../lib/api';
import { roleCan, slugify, useOrg } from '../../../../../lib/org-context';
import { qk } from '../../../../../lib/query-keys';

const TABS = ['overview', 'analysis', 'specs', 'environments'] as const;
type Tab = (typeof TABS)[number];
const SPEC_NAME = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;

function OverviewTab({ project }: { project: ProjectDto }) {
  const org = useOrg();
  const api = useApi();
  const repository = useQuery({
    queryKey: [...qk.repositories(org.orgId), project.repositoryId],
    queryFn: () => api.client.getRepository(org.orgId, project.repositoryId),
  });
  return (
    <QueryBoundary query={repository}>
      {(repo) => (
        <KeyValueList
          items={[
            {
              label: 'Repository',
              value: (
                <span className="flex flex-wrap items-center gap-2">
                  <span className="font-mono">{repo.fullName}</span>
                  <ConnectionLabel label={repo.connectionLabel} />
                </span>
              ),
            },
            { label: 'Root path', value: <span className="font-mono">{project.rootPath}</span> },
            {
              label: 'Build trust',
              value: repo.trustedForBuild ? (
                <Badge variant="success">Trusted for builds</Badge>
              ) : (
                <Badge variant="neutral">Not trusted for builds</Badge>
              ),
            },
            {
              label: 'Latest analysis',
              value:
                project.latestAnalysis === null ? (
                  'Not analyzed yet'
                ) : (
                  <StatusBadge kind="analysis" status={project.latestAnalysis.status} />
                ),
            },
            { label: 'Created', value: <Timestamp value={project.createdAt} /> },
          ]}
        />
      )}
    </QueryBoundary>
  );
}

function AnalysisTab({ project }: { project: ProjectDto }) {
  const org = useOrg();
  const api = useApi();
  const queryClient = useQueryClient();
  const [drawer, setDrawer] = useState(false);
  const [requested, setRequested] = useState<{ analysis: AnalysisDto; operation: OperationDto } | null>(null);
  const latest = project.latestAnalysis;
  const analysis = useQuery({
    queryKey: qk.analysis(org.orgId, latest?.id ?? 'none'),
    queryFn: () => api.client.getAnalysis(org.orgId, latest?.id ?? ''),
    enabled: latest !== null,
    refetchInterval: (q) =>
      q.state.data?.status === 'queued' || q.state.data?.status === 'running' ? 2000 : false,
  });
  const run = useMutation({
    mutationFn: () => api.client.createAnalysis(org.orgId, project.id),
    onSuccess: (data) => {
      setRequested(data);
    },
  });
  const canAnalyze = roleCan(org.role, 'analyses.create');
  const canOverride = roleCan(org.role, 'projects.write');
  const locked = run.isPending || requested !== null;

  const actions = (
    <div className="flex flex-wrap items-center gap-2">
      {canAnalyze ? (
        <Button
          variant="secondary"
          disabled={locked}
          onClick={() => {
            if (!locked) run.mutate();
          }}
        >
          {run.isPending ? 'Requesting…' : latest === null ? 'Run analysis' : 'Re-analyze'}
        </Button>
      ) : (
        <span className="text-text-muted">Running an analysis needs the analyses.create permission.</span>
      )}
      {canOverride ? (
        <Button
          variant="secondary"
          disabled={analysis.data?.result == null}
          onClick={() => {
            setDrawer(true);
          }}
        >
          Edit overrides
        </Button>
      ) : (
        <span className="text-text-muted">Editing overrides needs the projects.write permission.</span>
      )}
    </div>
  );
  return (
    <div className="flex flex-col gap-4">
      {actions}
      <MutationError error={run.error} />
      {requested === null ? null : (
        <AnalysisProgress
          key={requested.operation.id}
          operationId={requested.operation.id}
          analysisId={requested.analysis.id}
          projectId={project.id}
          onSucceeded={() => {
            setRequested(null);
            run.reset();
            void queryClient.invalidateQueries({ queryKey: qk.project(org.orgId, project.id) });
            void queryClient.invalidateQueries({ queryKey: qk.projects(org.orgId) });
          }}
        />
      )}
      {latest === null ? (
        <EmptyState
          title="No analysis yet"
          description="Run an analysis to find the components of this project."
        />
      ) : (
        <QueryBoundary query={analysis}>
          {(data) => (
            <div className="flex flex-col gap-4">
              <p className="flex flex-wrap items-center gap-2">
                <StatusBadge kind="analysis" status={data.status} />
                <span>Commit</span>
                <code className="font-mono">{data.commitSha.slice(0, 7)}</code>
                <Link
                  className="underline"
                  href={`/o/${org.slug}/projects/${project.id}/analyses/${data.id}`}
                >
                  Open this analysis
                </Link>
              </p>
              <AnalysisBody analysis={data} slug={org.slug} />
              <OverridesDrawer
                projectId={project.id}
                componentNames={data.result?.components.map((c) => c.name) ?? []}
                open={drawer}
                onOpenChange={setDrawer}
              />
            </div>
          )}
        </QueryBoundary>
      )}
    </div>
  );
}

function FromAnalysisDialog({
  project,
  open,
  onOpenChange,
}: {
  project: ProjectDto;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const org = useOrg();
  const api = useApi();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [name, setName] = useState(`${slugify(project.slug).slice(0, 24)}-spec`);
  const [attempted, setAttempted] = useState(false);
  const create = useMutation({
    mutationFn: () =>
      api.client.createSpec(org.orgId, project.id, {
        name: name.trim(),
        fromAnalysisId: project.latestAnalysis?.id ?? '',
      }),
    onSuccess: async (data) => {
      toast.push(`Spec ${data.spec.name} created from the analysis.`);
      await queryClient.invalidateQueries({ queryKey: qk.specs(org.orgId, project.id) });
      onOpenChange(false);
    },
  });
  const nameOk = SPEC_NAME.test(name.trim());
  function onSubmit(event: SyntheticEvent) {
    event.preventDefault();
    setAttempted(true);
    if (nameOk && !create.isPending) create.mutate();
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!create.isPending) onOpenChange(next);
      }}
    >
      <DialogContent
        title="New spec from analysis"
        description="Creates a draft spec from the latest analysis."
      >
        <form onSubmit={onSubmit} noValidate className="mt-3 flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="spec-name">Spec name</label>
            <Input
              id="spec-name"
              value={name}
              aria-invalid={attempted && !nameOk}
              aria-describedby="spec-name-help"
              onChange={(e) => {
                setName(e.target.value);
              }}
            />
            <p
              id="spec-name-help"
              className={attempted && !nameOk ? 'text-sm text-danger' : 'text-sm text-text-muted'}
            >
              Lowercase letters, digits and hyphens, 2 to 32 characters, starting with a letter.
            </p>
          </div>
          <MutationError error={create.error} />
          <div className="flex justify-end gap-2">
            <Button
              variant="secondary"
              disabled={create.isPending}
              onClick={() => {
                onOpenChange(false);
              }}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={create.isPending}>
              {create.isPending ? 'Creating…' : 'Create spec'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function SpecsTab({ project }: { project: ProjectDto }) {
  const org = useOrg();
  const api = useApi();
  const [dialog, setDialog] = useState(false);
  const specs = useQuery({
    queryKey: qk.specs(org.orgId, project.id),
    queryFn: () => api.client.listSpecs(org.orgId, project.id, { limit: 50 }),
  });
  const canWrite = roleCan(org.role, 'specs.write');
  const analyzed = project.latestAnalysis?.status === 'succeeded';
  const meta = useQuery({
    queryKey: qk.meta,
    queryFn: () => api.client.getMeta(),
    enabled: roleCan(org.role, 'ai.use'),
  });
  const aiOn = meta.data !== undefined && meta.data.features.aiProvider !== 'disabled';
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start gap-3">
        {canWrite ? (
          <>
            <div className="flex flex-col gap-1">
              <Button
                disabled={!analyzed}
                aria-describedby="from-analysis-help"
                onClick={() => {
                  setDialog(true);
                }}
              >
                From analysis
              </Button>
              {analyzed ? null : (
                <span id="from-analysis-help" className="text-sm text-text-muted">
                  Needs a finished analysis.
                </span>
              )}
            </div>
            <div className="flex flex-col gap-1">
              <Button variant="secondary" disabled aria-describedby="blank-help">
                Blank
              </Button>
              <span id="blank-help" className="text-sm text-text-muted">
                Available with the spec editor
              </span>
            </div>
          </>
        ) : (
          <span className="text-text-muted">Creating specs needs the specs.write permission.</span>
        )}
        {roleCan(org.role, 'ai.use') ? (
          aiOn ? (
            <Link
              className={buttonVariants({ variant: 'secondary' })}
              href={`/o/${org.slug}/projects/${project.id}/architect`}
            >
              Ask AI Architect
            </Link>
          ) : (
            <div className="flex flex-col gap-1">
              <Button variant="secondary" disabled aria-describedby="architect-help">
                Ask AI Architect
              </Button>
              <span id="architect-help" className="text-sm text-text-muted">
                {meta.isPending ? 'Checking whether AI is available.' : 'AI is disabled for this deployment.'}
              </span>
            </div>
          )
        ) : null}
      </div>
      <QueryBoundary query={specs}>
        {(page) =>
          page.items.length === 0 ? (
            <EmptyState
              title="No specs yet"
              description="Create a spec from the analysis to describe the environment."
            />
          ) : (
            <Table caption="Specs of this project">
              <TableHead>
                <Th>Name</Th>
                <Th>Latest revision</Th>
                <Th>Updated</Th>
              </TableHead>
              <tbody>
                {page.items.map((spec) => (
                  <Tr key={spec.id}>
                    <th scope="row" className="px-3 py-2 text-left font-medium">
                      <Link
                        className="underline"
                        href={`/o/${org.slug}/projects/${project.id}/specs/${spec.id}`}
                      >
                        {spec.name}
                      </Link>
                      {spec.archivedAt === null ? null : <Badge className="ml-2">Archived</Badge>}
                    </th>
                    <Td>{spec.latestRevision}</Td>
                    <Td>
                      <Timestamp value={spec.updatedAt} />
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          )
        }
      </QueryBoundary>
      <FromAnalysisDialog key={String(dialog)} project={project} open={dialog} onOpenChange={setDialog} />
    </div>
  );
}

function EnvironmentsTab({ project }: { project: ProjectDto }) {
  const org = useOrg();
  const api = useApi();
  const environments = useQuery({
    queryKey: qk.environments(org.orgId, { projectId: project.id }),
    queryFn: () => api.client.listEnvironments(org.orgId, { projectId: project.id, limit: 50 }),
  });
  return (
    <QueryBoundary query={environments}>
      {(page) =>
        page.items.length === 0 ? (
          <EmptyState
            title="No environments yet"
            description="Environments created from this project show up here."
          />
        ) : (
          <Table caption="Environments of this project">
            <TableHead>
              <Th>Name</Th>
              <Th>Status</Th>
              <Th>Expires</Th>
            </TableHead>
            <tbody>
              {page.items.map((env) => (
                <Tr key={env.id}>
                  <th scope="row" className="px-3 py-2 text-left font-medium">
                    {env.name}
                  </th>
                  <Td>
                    <StatusBadge kind="environment" status={env.status} />
                  </Td>
                  <Td>
                    <Timestamp value={env.expiresAt} />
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

function ProjectDetail() {
  const org = useOrg();
  const api = useApi();
  const router = useRouter();
  const params = useParams<{ projectId: string }>();
  const search = useSearchParams();
  const requested = search.get('tab');
  const tab: Tab = TABS.find((t) => t === requested) ?? 'overview';
  const canRead = roleCan(org.role, 'projects.read');
  const project = useQuery({
    queryKey: qk.project(org.orgId, params.projectId),
    queryFn: () => api.client.getProject(org.orgId, params.projectId),
    enabled: canRead,
  });
  if (!canRead) return <ForbiddenState />;
  return (
    <QueryBoundary query={project}>
      {(data) => (
        <div className="flex flex-col gap-4">
          <div>
            <h1 className="text-2xl font-semibold">{data.name}</h1>
            <p className="font-mono text-sm text-text-muted">{data.slug}</p>
          </div>
          <Tabs
            value={tab}
            onValueChange={(next) => {
              router.replace(`/o/${org.slug}/projects/${data.id}?tab=${next}`);
            }}
          >
            <TabsList aria-label="Project sections">
              <TabsTrigger value="overview">Overview</TabsTrigger>
              <TabsTrigger value="analysis">Analysis</TabsTrigger>
              <TabsTrigger value="specs">Specs</TabsTrigger>
              <TabsTrigger value="environments">Environments</TabsTrigger>
            </TabsList>
            <TabsContent value="overview">
              <OverviewTab project={data} />
            </TabsContent>
            <TabsContent value="analysis">
              <AnalysisTab project={data} />
            </TabsContent>
            <TabsContent value="specs">
              <SpecsTab project={data} />
            </TabsContent>
            <TabsContent value="environments">
              <EnvironmentsTab project={data} />
            </TabsContent>
          </Tabs>
        </div>
      )}
    </QueryBoundary>
  );
}

/** S-07. `useSearchParams` needs a Suspense boundary in a prerendered route. */
export default function ProjectDetailPage() {
  return (
    <Suspense fallback={<Skeleton className="h-40 w-full" />}>
      <ProjectDetail />
    </Suspense>
  );
}
