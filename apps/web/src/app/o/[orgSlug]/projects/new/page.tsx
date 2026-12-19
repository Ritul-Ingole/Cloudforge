'use client';

import type {
  AnalysisDto,
  GithubInstallationDto,
  OperationDto,
  ProjectDto,
  RepositoryDto,
} from '@cloudforge/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { SyntheticEvent } from 'react';
import { AnalysisProgress } from '../../../../../components/domain/AnalysisProgress';
import { ConnectionLabel } from '../../../../../components/domain/ConnectionLabel';
import {
  ForbiddenState,
  MutationError,
  QueryBoundary,
} from '../../../../../components/settings/SectionState';
import { Banner } from '../../../../../components/ui/banner';
import { Button } from '../../../../../components/ui/button';
import { EmptyState } from '../../../../../components/ui/empty-state';
import { Input } from '../../../../../components/ui/input';
import { Select } from '../../../../../components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../../../components/ui/Tabs';
import { useApi } from '../../../../../lib/api';
import { navigateToExternal } from '../../../../../lib/navigate';
import { roleCan, slugify, useOrg } from '../../../../../lib/org-context';
import { qk } from '../../../../../lib/query-keys';
import { fetchAllRepositories } from '../../../../../lib/repositories';

const FIXTURE_TEXT =
  'Fixtures are sample repositories bundled with CloudForge. They are not connected to GitHub.';

type Source =
  | { kind: 'connected'; repository: RepositoryDto }
  | { kind: 'fixture'; name: string }
  | { kind: 'github'; installationRecordId: string; providerRepoId: string; fullName: string };

const STEPS = ['Source', 'Project', 'Analyze'] as const;

/** The stepper. The current step carries `aria-current="step"`; finished steps say so in text. */
function Stepper({ current }: { current: 1 | 2 | 3 }) {
  return (
    <ol aria-label="Steps" className="flex flex-wrap gap-4">
      {STEPS.map((label, index) => {
        const number = index + 1;
        const done = number < current;
        return (
          <li
            key={label}
            aria-current={number === current ? 'step' : undefined}
            className={`flex items-center gap-2 ${number === current ? 'font-semibold' : 'text-text-muted'}`}
          >
            <span className="flex size-6 items-center justify-center rounded-full border border-border">
              {done ? <Check aria-hidden="true" className="size-3" /> : number}
            </span>
            <span>
              {label}
              {done ? <span className="sr-only"> (completed)</span> : null}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function FixtureChoice({ value, onChange }: { value: string | null; onChange: (name: string) => void }) {
  const org = useOrg();
  const api = useApi();
  const query = useQuery({
    queryKey: qk.fixtures(org.orgId),
    queryFn: () => api.client.listFixtures(org.orgId),
  });
  return (
    <div className="flex flex-col gap-3">
      <p>{FIXTURE_TEXT}</p>
      <QueryBoundary query={query}>
        {(fixtures) =>
          fixtures.length === 0 ? (
            <EmptyState
              title="No fixtures available"
              description="This deployment has no sample repositories."
            />
          ) : (
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 font-medium">Fixture repository</legend>
              {fixtures.map((fixture) => (
                <div key={fixture.name} className="flex items-start gap-2">
                  <input
                    type="radio"
                    name="fixture"
                    id={`fixture-${fixture.name}`}
                    checked={value === fixture.name}
                    onChange={() => {
                      onChange(fixture.name);
                    }}
                  />
                  <label htmlFor={`fixture-${fixture.name}`}>
                    <span className="font-mono">{fixture.name}</span>
                    <span className="block text-sm text-text-muted">{fixture.description}</span>
                  </label>
                </div>
              ))}
            </fieldset>
          )
        }
      </QueryBoundary>
    </div>
  );
}

function GithubChoice({
  value,
  onChange,
}: {
  value: Extract<Source, { kind: 'github' }> | null;
  onChange: (source: Extract<Source, { kind: 'github' }>) => void;
}) {
  const org = useOrg();
  const api = useApi();
  const [installationId, setInstallationId] = useState('');
  const [refused, setRefused] = useState(false);
  const installations = useQuery({
    queryKey: qk.githubInstallations(org.orgId),
    queryFn: () => api.client.listGithubInstallations(org.orgId),
  });
  const candidates = useQuery({
    queryKey: qk.installationRepositories(org.orgId, installationId),
    queryFn: () => api.client.listInstallationRepositories(org.orgId, installationId, { limit: 50 }),
    enabled: installationId !== '',
  });
  const link = useMutation({
    mutationFn: () => api.client.createGithubInstallLink(org.orgId),
    onSuccess: (data) => {
      setRefused(!navigateToExternal(data.installUrl));
    },
  });
  const installButton = roleCan(org.role, 'github.manage') ? (
    <div>
      <Button
        variant="secondary"
        disabled={link.isPending}
        onClick={() => {
          setRefused(false);
          link.mutate();
        }}
      >
        {link.isPending ? 'Opening GitHub…' : 'Install GitHub App'}
      </Button>
    </div>
  ) : null;
  return (
    <div className="flex flex-col gap-3">
      {refused ? (
        <Banner variant="danger" title="The install link was refused">
          <p>It is not a secure GitHub address, so it was not opened.</p>
        </Banner>
      ) : null}
      <MutationError error={link.error} />
      <QueryBoundary query={installations}>
        {(items: GithubInstallationDto[]) =>
          items.length === 0 ? (
            <EmptyState
              title="No GitHub installations yet"
              description="Install the GitHub App on an account to choose a repository."
              action={installButton}
            />
          ) : (
            <>
              <div className="flex flex-col gap-1">
                <label htmlFor="installation">Installation</label>
                <Select
                  id="installation"
                  value={installationId}
                  onChange={(e) => {
                    setInstallationId(e.target.value);
                  }}
                >
                  <option value="">Choose an installation…</option>
                  {items.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.accountLogin}
                    </option>
                  ))}
                </Select>
              </div>
              {installationId === '' ? null : (
                <QueryBoundary query={candidates}>
                  {(page) =>
                    page.items.length === 0 ? (
                      <EmptyState
                        title="No repositories"
                        description="This installation has no repositories."
                      />
                    ) : (
                      <fieldset className="flex flex-col gap-2">
                        <legend className="mb-1 font-medium">GitHub repository</legend>
                        {page.items.map((repo) => (
                          <div key={repo.providerRepoId} className="flex items-center gap-2">
                            <input
                              type="radio"
                              name="github-repo"
                              id={`gh-${repo.providerRepoId}`}
                              checked={value?.providerRepoId === repo.providerRepoId}
                              onChange={() => {
                                onChange({
                                  kind: 'github',
                                  installationRecordId: installationId,
                                  providerRepoId: repo.providerRepoId,
                                  fullName: repo.fullName,
                                });
                              }}
                            />
                            <label htmlFor={`gh-${repo.providerRepoId}`}>
                              <span className="font-mono">{repo.fullName}</span>
                              {repo.private ? ' (private)' : ''}
                              {repo.alreadyConnected ? ' (already connected)' : ''}
                            </label>
                          </div>
                        ))}
                      </fieldset>
                    )
                  }
                </QueryBoundary>
              )}
              {installButton}
            </>
          )
        }
      </QueryBoundary>
    </div>
  );
}

/**
 * For members who may create projects but not connect repositories (a developer): the repositories that are
 * already connected. Listing fixtures needs `repositories.connect` (API section 7), so this is the way to use a
 * fixture an admin connected earlier.
 */
function ConnectedChoice({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (repository: RepositoryDto) => void;
}) {
  const org = useOrg();
  const api = useApi();
  const query = useQuery({
    queryKey: qk.repositories(org.orgId),
    queryFn: () => fetchAllRepositories(api.client, org.orgId),
  });
  return (
    <div className="flex flex-col gap-3">
      <p>
        Choose a repository that is already connected. Connecting a new repository needs the
        repositories.connect permission.
      </p>
      <QueryBoundary query={query}>
        {(all) => {
          const connected = all.filter((r) => r.disconnectedAt === null);
          return connected.length === 0 ? (
            <EmptyState
              title="No repositories are connected yet"
              description="Ask an owner or admin to connect a repository."
            />
          ) : (
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 font-medium">Connected repositories</legend>
              {connected.map((repo) => (
                <div key={repo.id} className="flex items-start gap-2">
                  <input
                    type="radio"
                    name="connected-repo"
                    id={`repo-${repo.id}`}
                    checked={value === repo.id}
                    onChange={() => {
                      onChange(repo);
                    }}
                  />
                  <label htmlFor={`repo-${repo.id}`} className="flex flex-wrap items-center gap-2">
                    <span className="font-mono">{repo.fullName}</span>
                    <ConnectionLabel label={repo.connectionLabel} />
                  </label>
                </div>
              ))}
            </fieldset>
          );
        }}
      </QueryBoundary>
    </div>
  );
}

function SourceStep({ onConnected }: { onConnected: (repository: RepositoryDto) => void }) {
  const org = useOrg();
  const api = useApi();
  const queryClient = useQueryClient();
  const [source, setSource] = useState<Source | null>(null);
  const app = useQuery({ queryKey: qk.githubApp, queryFn: () => api.client.getGithubApp() });
  const githubEnabled = app.data?.enabled === true;
  const [tab, setTab] = useState<'github' | 'fixture' | null>(null);
  const activeTab = tab ?? (githubEnabled ? 'github' : 'fixture');

  const connect = useMutation({
    mutationFn: async (chosen: Source): Promise<RepositoryDto> => {
      if (chosen.kind === 'connected') return chosen.repository;
      // Reuse a repository that is already connected instead of connecting it twice.
      const existing = await fetchAllRepositories(api.client, org.orgId);
      const fullName = chosen.kind === 'fixture' ? `fixtures/${chosen.name}` : chosen.fullName;
      const found = existing.find((r) => r.fullName === fullName && r.disconnectedAt === null);
      if (found !== undefined) return found;
      return chosen.kind === 'fixture'
        ? api.client.connectRepository(org.orgId, { provider: 'local_fixture', fixtureName: chosen.name })
        : api.client.connectRepository(org.orgId, {
            provider: 'github',
            installationRecordId: chosen.installationRecordId,
            providerRepoId: chosen.providerRepoId,
          });
    },
    onSuccess: async (repository) => {
      await queryClient.invalidateQueries({ queryKey: qk.repositories(org.orgId) });
      onConnected(repository);
    },
  });
  const canConnect = roleCan(org.role, 'repositories.connect');

  function onSubmit(event: SyntheticEvent) {
    event.preventDefault();
    if (source === null || connect.isPending) return; // no double submit
    connect.mutate(source);
  }
  if (!canConnect) {
    return (
      <form onSubmit={onSubmit} className="flex flex-col gap-4">
        <ConnectedChoice
          value={source?.kind === 'connected' ? source.repository.id : null}
          onChange={(repository) => {
            setSource({ kind: 'connected', repository });
          }}
        />
        <MutationError error={connect.error} />
        <div className="flex justify-end">
          <Button type="submit" disabled={source === null || connect.isPending}>
            {connect.isPending ? 'Connecting…' : 'Continue'}
          </Button>
        </div>
      </form>
    );
  }
  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4">
      <Tabs
        value={activeTab}
        onValueChange={(value) => {
          setTab(value as 'github' | 'fixture');
          setSource(null);
        }}
      >
        <TabsList aria-label="Repository source">
          {githubEnabled ? <TabsTrigger value="github">GitHub</TabsTrigger> : null}
          <TabsTrigger value="fixture">Local fixture</TabsTrigger>
        </TabsList>
        {githubEnabled ? (
          <TabsContent value="github">
            <GithubChoice value={source?.kind === 'github' ? source : null} onChange={setSource} />
          </TabsContent>
        ) : null}
        <TabsContent value="fixture">
          <FixtureChoice
            value={source?.kind === 'fixture' ? source.name : null}
            onChange={(name) => {
              setSource({ kind: 'fixture', name });
            }}
          />
        </TabsContent>
      </Tabs>
      <MutationError error={connect.error} />
      <div className="flex justify-end">
        <Button type="submit" disabled={source === null || connect.isPending}>
          {connect.isPending ? 'Connecting…' : 'Continue'}
        </Button>
      </div>
    </form>
  );
}

function ProjectStep({
  repository,
  onBack,
  onCreated,
}: {
  repository: RepositoryDto;
  onBack: () => void;
  onCreated: (project: ProjectDto) => void;
}) {
  const org = useOrg();
  const api = useApi();
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [rootPath, setRootPath] = useState('.');
  const [attempted, setAttempted] = useState(false);
  const create = useMutation({
    mutationFn: () =>
      api.client.createProject(org.orgId, {
        repositoryId: repository.id,
        name: name.trim(),
        ...(slug.trim() === '' ? {} : { slug: slug.trim() }),
        rootPath: rootPath.trim() === '' ? '.' : rootPath.trim(),
      }),
    onSuccess: async (project) => {
      await queryClient.invalidateQueries({ queryKey: qk.projects(org.orgId) });
      onCreated(project);
    },
  });
  const nameOk = name.trim().length >= 1 && name.trim().length <= 60;
  function onSubmit(event: SyntheticEvent) {
    event.preventDefault();
    setAttempted(true);
    if (!nameOk || create.isPending) return; // no double submit
    create.mutate();
  }
  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
      <p className="flex flex-wrap items-center gap-2">
        Repository: <span className="font-mono">{repository.fullName}</span>
        <ConnectionLabel label={repository.connectionLabel} />
      </p>
      <div className="flex flex-col gap-1">
        <label htmlFor="project-name">Name</label>
        <Input
          id="project-name"
          value={name}
          maxLength={60}
          aria-invalid={attempted && !nameOk}
          aria-describedby={attempted && !nameOk ? 'project-name-error' : undefined}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
        {attempted && !nameOk ? (
          <p id="project-name-error" className="text-sm text-danger">
            Enter a name of 1 to 60 characters.
          </p>
        ) : null}
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="project-slug">Slug</label>
        <Input
          id="project-slug"
          value={slug}
          maxLength={64}
          placeholder={slugify(name)}
          aria-describedby="project-slug-help"
          onChange={(e) => {
            setSlug(e.target.value);
          }}
        />
        <p id="project-slug-help" className="text-sm text-text-muted">
          Leave it empty to use the name.
        </p>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="project-root">Root path</label>
        <Input
          id="project-root"
          value={rootPath}
          maxLength={255}
          onChange={(e) => {
            setRootPath(e.target.value);
          }}
        />
      </div>
      <MutationError error={create.error} />
      <div className="flex justify-between">
        <Button variant="secondary" onClick={onBack} disabled={create.isPending}>
          Back
        </Button>
        <Button type="submit" disabled={create.isPending}>
          {create.isPending ? 'Creating…' : 'Create project'}
        </Button>
      </div>
    </form>
  );
}

function AnalyzeStep({ project }: { project: ProjectDto }) {
  const org = useOrg();
  const api = useApi();
  const router = useRouter();
  const [requested, setRequested] = useState<{ analysis: AnalysisDto; operation: OperationDto } | null>(null);
  const run = useMutation({
    mutationFn: () => api.client.createAnalysis(org.orgId, project.id),
    onSuccess: (data) => {
      setRequested(data);
    },
  });
  const locked = run.isPending || requested !== null;
  return (
    <div className="flex flex-col gap-4">
      <p>
        Project <span className="font-semibold">{project.name}</span> was created. Run the first analysis to
        find its components.
      </p>
      <MutationError error={run.error} />
      {requested === null ? null : (
        <AnalysisProgress
          key={requested.operation.id}
          operationId={requested.operation.id}
          analysisId={requested.analysis.id}
          projectId={project.id}
          onSucceeded={() => {
            router.push(`/o/${org.slug}/projects/${project.id}?tab=analysis`);
          }}
        />
      )}
      <div className="flex justify-end gap-2">
        {requested === null ? null : (
          <Button
            variant="secondary"
            onClick={() => {
              setRequested(null);
              run.reset();
            }}
          >
            Start over
          </Button>
        )}
        <Button
          disabled={locked}
          onClick={() => {
            if (!locked) run.mutate();
          }}
        >
          {run.isPending ? 'Requesting…' : 'Run analysis'}
        </Button>
      </div>
    </div>
  );
}

/** S-06. Source, project, analysis. Nothing is shown as done before the server says so. */
export default function NewProjectPage() {
  const org = useOrg();
  const [repository, setRepository] = useState<RepositoryDto | null>(null);
  const [project, setProject] = useState<ProjectDto | null>(null);
  if (!roleCan(org.role, 'projects.write')) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-2xl font-semibold">New project</h1>
        <ForbiddenState />
      </div>
    );
  }
  const step = project !== null ? 3 : repository !== null ? 2 : 1;
  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <h1 className="text-2xl font-semibold">New project</h1>
      <Stepper current={step} />
      <section aria-label={`Step ${String(step)}: ${STEPS[step - 1] ?? ''}`}>
        {project !== null ? (
          <AnalyzeStep project={project} />
        ) : repository !== null ? (
          <ProjectStep
            repository={repository}
            onBack={() => {
              setRepository(null);
            }}
            onCreated={setProject}
          />
        ) : (
          <SourceStep onConnected={setRepository} />
        )}
      </section>
    </div>
  );
}
