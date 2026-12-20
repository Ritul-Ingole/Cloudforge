'use client';

import { ApiError } from '@cloudforge/api-client';
import type { EnvironmentDto, SpecRevisionDto } from '@cloudforge/contracts';
import { parseSpecYaml } from '@cloudforge/spec';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useId, useMemo, useState } from 'react';
import type { SyntheticEvent } from 'react';
import { RefPicker, isRefComplete } from '../../../../../components/domain/RefPicker';
import type { RefValue } from '../../../../../components/domain/RefPicker';
import { ForbiddenState, MutationError } from '../../../../../components/settings/SectionState';
import { Button } from '../../../../../components/ui/button';
import { Checkbox } from '../../../../../components/ui/Checkbox';
import { Input } from '../../../../../components/ui/input';
import { Select } from '../../../../../components/ui/select';
import { Skeleton } from '../../../../../components/ui/skeleton';
import { useApi } from '../../../../../lib/api';
import { roleCan, useOrg } from '../../../../../lib/org-context';
import { qk } from '../../../../../lib/query-keys';

const NAME = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;
type Profile = 'minimal-cost' | 'balanced';
const PROFILES: { value: Profile; label: string; help: string }[] = [
  { value: 'minimal-cost', label: 'Minimal cost', help: 'The smallest sizes that satisfy the spec.' },
  { value: 'balanced', label: 'Balanced', help: 'Larger sizes where they help startup time and isolation.' },
];

function nameProblem(name: string): string | null {
  if (name === '') return 'Enter a name.';
  if (!NAME.test(name)) {
    return 'Use 2 to 32 lowercase letters, digits or hyphens, starting with a letter and not ending with a hyphen.';
  }
  return null;
}

/** What a failed `createEnvironment` or `createPlan` means for the form. */
function describeFailure(error: unknown): { field: 'name' | null; message: string } {
  if (error instanceof ApiError) {
    if (error.status === 409 && error.code === 'CONFLICT') {
      return { field: 'name', message: 'An environment with this name already exists. Choose another name.' };
    }
    if (error.code === 'QUOTA_EXCEEDED' || error.code.includes('QUOTA')) {
      return { field: null, message: `The organization quota is reached: ${error.message}` };
    }
  }
  return { field: null, message: '' };
}

function NewEnvironmentForm() {
  const org = useOrg();
  const api = useApi();
  const router = useRouter();
  const queryClient = useQueryClient();
  const search = useSearchParams();
  const uid = useId();
  const [projectId, setProjectId] = useState(search.get('projectId') ?? '');
  const [specId, setSpecId] = useState(search.get('specId') ?? '');
  const [revision, setRevision] = useState<number | null>(null);
  const [ref, setRef] = useState<RefValue | null>(null);
  const [name, setName] = useState('');
  const [profile, setProfile] = useState<Profile | null>(null);
  const [prepare, setPrepare] = useState(true);
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  // Once the environment exists a retry must reuse it: two environments are never created for one submit.
  const [created, setCreated] = useState<EnvironmentDto | null>(null);

  const projects = useQuery({
    queryKey: qk.projects(org.orgId),
    queryFn: () => api.client.listProjects(org.orgId, { limit: 100 }),
  });
  const specs = useQuery({
    queryKey: qk.specs(org.orgId, projectId),
    queryFn: () => api.client.listSpecs(org.orgId, projectId, { limit: 100 }),
    enabled: projectId !== '',
  });
  const spec = specs.data?.items.find((s) => s.id === specId) ?? null;
  const revisions = useQuery({
    queryKey: qk.specRevisions(org.orgId, specId),
    queryFn: () => api.client.listSpecRevisions(org.orgId, specId, { limit: 50 }),
    enabled: spec !== null,
  });
  const chosen: SpecRevisionDto | undefined =
    revisions.data?.items.find((r) => r.revision === (revision ?? spec?.latestRevision)) ??
    revisions.data?.items[0];
  const project = projects.data?.items.find((p) => p.id === projectId) ?? null;

  const parsed = useMemo(() => (chosen === undefined ? null : parseSpecYaml(chosen.contentYaml)), [chosen]);
  const specTarget = parsed?.ok === true ? parsed.spec.spec.target : null;
  const specTtl = parsed?.ok === true ? (parsed.spec.spec.ttl?.hours ?? null) : null;
  const specProfile: Profile =
    parsed?.ok === true ? (parsed.spec.spec.planningProfile ?? 'minimal-cost') : 'minimal-cost';
  const effectiveProfile = profile ?? specProfile;

  const onRef = useCallback((next: RefValue | null) => {
    setRef(next);
  }, []);

  const nameIssue = nameProblem(name);
  const refOk = isRefComplete(ref);
  const ready = project !== null && spec !== null && chosen !== undefined && refOk && nameIssue === null;
  const failed = failure === null ? null : describeFailure(failure);

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    setAttempted(true);
    if (!ready || busy || !isRefComplete(ref)) return;
    setBusy(true);
    setFailure(null);
    let environment = created;
    try {
      if (environment === null) {
        environment = await api.client.createEnvironment(org.orgId, {
          projectId,
          name,
          specId,
          specRevision: chosen.revision,
          ref,
        });
        setCreated(environment);
        void queryClient.invalidateQueries({ queryKey: ['org', org.orgId, 'environments'] });
      }
      const plan = await api.client.createPlan(org.orgId, environment.id, {
        specRevisionId: chosen.id,
        planningProfile: effectiveProfile,
        prepare,
      });
      router.push(`/o/${org.slug}/environments/${environment.id}/plans/${plan.id}`);
    } catch (error) {
      // A rejected plan is stored: its issues are shown on S-14.
      const rejected =
        error instanceof ApiError && error.status === 422
          ? error.details.find((d) => (d as { code?: unknown }).code === 'plan.rejected')
          : undefined;
      const planId = (rejected as { meta?: { planId?: unknown } } | undefined)?.meta?.planId;
      if (environment !== null && typeof planId === 'string') {
        router.push(`/o/${org.slug}/environments/${environment.id}/plans/${planId}`);
        return;
      }
      setFailure(error);
      setBusy(false);
    }
  }

  const locked = busy || created !== null;
  return (
    <form onSubmit={(event) => void submit(event)} noValidate className="flex max-w-2xl flex-col gap-5">
      <div className="flex flex-col gap-1">
        <label htmlFor={`${uid}-project`} className="font-medium">
          Project
        </label>
        <Select
          id={`${uid}-project`}
          value={projectId}
          disabled={locked}
          aria-invalid={attempted && project === null}
          onChange={(event) => {
            setProjectId(event.target.value);
            setSpecId('');
            setRevision(null);
            setRef(null);
          }}
        >
          <option value="">Choose a project…</option>
          {(projects.data?.items ?? []).map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
        {projects.data !== undefined && projects.data.items.length === 0 ? (
          <p className="text-sm text-text-muted">
            There are no projects yet.{' '}
            <Link className="underline" href={`/o/${org.slug}/projects/new`}>
              Create a project first
            </Link>
            .
          </p>
        ) : null}
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={`${uid}-spec`} className="font-medium">
          Spec
        </label>
        <Select
          id={`${uid}-spec`}
          value={specId}
          disabled={locked || projectId === ''}
          aria-invalid={attempted && spec === null}
          onChange={(event) => {
            setSpecId(event.target.value);
            setRevision(null);
            setProfile(null);
          }}
        >
          <option value="">Choose a spec…</option>
          {(specs.data?.items ?? [])
            .filter((s) => s.archivedAt === null && s.latestRevision > 0)
            .map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
        </Select>
        {specs.data !== undefined && specs.data.items.length === 0 && projectId !== '' ? (
          <p className="text-sm text-text-muted">
            This project has no specs yet.{' '}
            <Link className="underline" href={`/o/${org.slug}/projects/${projectId}?tab=specs`}>
              Create one from an analysis
            </Link>
            .
          </p>
        ) : null}
      </div>

      {spec === null ? null : (
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-1">
            <label htmlFor={`${uid}-revision`} className="font-medium">
              Revision
            </label>
            <Select
              id={`${uid}-revision`}
              value={String(chosen?.revision ?? spec.latestRevision)}
              disabled={locked}
              onChange={(event) => {
                setRevision(Number(event.target.value));
                setProfile(null);
              }}
            >
              {(revisions.data?.items ?? []).map((r) => (
                <option key={r.id} value={String(r.revision)}>
                  Revision {String(r.revision)}
                  {r.revision === spec.latestRevision ? ' (latest)' : ''}
                </option>
              ))}
            </Select>
          </div>
          {parsed === null ? null : parsed.ok ? (
            <p>
              Target <span className="font-mono">{specTarget}</span>
              {specTtl === null ? '' : `, time to live ${String(specTtl)} h`}.
            </p>
          ) : (
            <p className="text-danger">
              This revision is not a valid spec, so a plan cannot be made from it. Open it in the spec editor
              to fix it.
            </p>
          )}
        </div>
      )}

      <RefPicker
        repositoryId={project?.repositoryId ?? null}
        value={ref}
        onChange={onRef}
        disabled={locked}
      />

      <div className="flex flex-col gap-1">
        <label htmlFor={`${uid}-name`} className="font-medium">
          Name
        </label>
        <Input
          id={`${uid}-name`}
          value={name}
          maxLength={32}
          disabled={locked}
          autoComplete="off"
          aria-invalid={(name !== '' || attempted) && nameIssue !== null}
          aria-describedby={`${uid}-name-help`}
          onChange={(event) => {
            setName(event.target.value);
          }}
        />
        <p
          id={`${uid}-name-help`}
          className={
            (name !== '' || attempted) && nameIssue !== null
              ? 'text-sm text-danger'
              : 'text-sm text-text-muted'
          }
        >
          {failed?.field === 'name'
            ? failed.message
            : (name !== '' || attempted) && nameIssue !== null
              ? nameIssue
              : 'Lowercase letters, digits and hyphens, 2 to 32 characters.'}
        </p>
      </div>

      <fieldset className="flex flex-col gap-2" disabled={locked}>
        <legend className="font-medium">Planning profile</legend>
        {PROFILES.map((p) => (
          <label key={p.value} className="flex items-start gap-2">
            <input
              type="radio"
              name={`${uid}-profile`}
              className="mt-1"
              checked={effectiveProfile === p.value}
              onChange={() => {
                setProfile(p.value);
              }}
            />
            <span>
              <span className="font-medium">{p.label}</span>
              {p.value === specProfile ? <span className="text-text-muted"> (from the spec)</span> : null}
              <span className="block text-sm text-text-muted">{p.help}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <Checkbox
        label="Prepare automatically"
        checked={prepare}
        onCheckedChange={setPrepare}
        disabled={locked}
      />

      {failure !== null && failed?.field !== 'name' ? (
        failed?.message ? (
          <p role="alert" className="text-danger">
            {failed.message}
          </p>
        ) : (
          <MutationError error={failure} />
        )
      ) : null}
      {created !== null && failure !== null ? (
        <p className="text-sm text-text-muted">
          The environment <span className="font-mono">{created.name}</span> was created. Trying again will
          only create the plan.
        </p>
      ) : null}

      <div className="flex gap-2">
        <Button type="submit" disabled={busy}>
          {busy ? 'Creating…' : created !== null ? 'Retry creating the plan' : 'Create environment'}
        </Button>
        <Link className="inline-flex h-9 items-center px-3 underline" href={`/o/${org.slug}/environments`}>
          Cancel
        </Link>
      </div>
    </form>
  );
}

/** S-12. Creates the environment, then its first plan, then opens the plan (S-14). */
export default function NewEnvironmentPage() {
  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-2xl font-semibold">New environment</h1>
      <Suspense fallback={<Skeleton className="h-40 w-full" />}>
        <NewEnvironmentFormBoundary />
      </Suspense>
    </div>
  );
}

function NewEnvironmentFormBoundary() {
  const org = useOrg();
  if (!roleCan(org.role, 'environments.create')) return <ForbiddenState />;
  return <NewEnvironmentForm />;
}
