'use client';

import type { EnvironmentDto, EventEnvelope, OperationDto } from '@cloudforge/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useId, useState } from 'react';
import type { ReactNode } from 'react';
import { CostBadge } from '../../../../../components/domain/CostBadge';
import { EndpointList } from '../../../../../components/domain/EndpointList';
import { EventList } from '../../../../../components/domain/EventList';
import { ExpiryCountdown } from '../../../../../components/domain/ExpiryCountdown';
import { LiveAnnouncer } from '../../../../../components/domain/LiveAnnouncer';
import { OperationTimeline } from '../../../../../components/domain/OperationTimeline';
import { ResourceTable } from '../../../../../components/domain/ResourceTable';
import { StatusBadge, deriveLabel } from '../../../../../components/domain/StatusBadge';
import {
  ForbiddenState,
  MutationError,
  QueryBoundary,
} from '../../../../../components/settings/SectionState';
import { useSession } from '../../../../../components/shell/session-gate';
import { Banner } from '../../../../../components/ui/banner';
import { Button } from '../../../../../components/ui/button';
import { Checkbox } from '../../../../../components/ui/Checkbox';
import { ConfirmDialog } from '../../../../../components/ui/ConfirmDialog';
import { Dialog, DialogContent } from '../../../../../components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../../../../components/ui/dropdown-menu';
import { EmptyState } from '../../../../../components/ui/empty-state';
import { Input } from '../../../../../components/ui/input';
import { Skeleton } from '../../../../../components/ui/skeleton';
import { Table, TableHead, Td, Th, Tr } from '../../../../../components/ui/Table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../../../components/ui/Tabs';
import { Timestamp } from '../../../../../components/ui/timestamp';
import { useToast } from '../../../../../components/ui/toast';
import { useApi } from '../../../../../lib/api';
import { roleCan, useOrg } from '../../../../../lib/org-context';
import { qk } from '../../../../../lib/query-keys';

const TABS = ['overview', 'plans', 'resources', 'operations', 'events'] as const;
type Tab = (typeof TABS)[number];
const EVENT_PAGES = 5;
const EVENT_PAGE = 200;

type Requested = { text: string; operationId: string | null };
type Dialogs = 'extend' | 'delete' | 'force' | null;

function OperationLink({ id }: { id: string }) {
  const org = useOrg();
  return (
    <Link className="font-mono underline" href={`/o/${org.slug}/operations/${id}`}>
      {id}
    </Link>
  );
}

function ForceDestroyDialog({
  environment,
  open,
  onOpenChange,
  busy,
  error,
  onConfirm,
}: {
  environment: EnvironmentDto;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  error: unknown;
  onConfirm: () => void;
}) {
  const uid = useId();
  const [typed, setTyped] = useState('');
  const [understood, setUnderstood] = useState(false);
  const ready = typed === environment.name && understood;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      {open ? (
        <DialogContent
          title="Force destroy this environment?"
          description="Destroys the environment even though automation was stopped."
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            document.getElementById(`${uid}-cancel`)?.focus();
          }}
        >
          <div className="mt-2 flex flex-col gap-3">
            <p className="text-text-muted">
              Force destroy removes what CloudForge manages for{' '}
              <span className="font-mono">{environment.name}</span> without waiting for the running operation.
              Data is not retained.
            </p>
            <div className="flex flex-col gap-1">
              <label htmlFor={`${uid}-name`}>Type the environment name to confirm</label>
              <Input
                id={`${uid}-name`}
                value={typed}
                autoComplete="off"
                onChange={(event) => {
                  setTyped(event.target.value);
                }}
              />
            </div>
            <Checkbox
              label="I understand automation was stopped for a reason"
              checked={understood}
              onCheckedChange={setUnderstood}
            />
            <MutationError error={error} />
            <div className="flex justify-end gap-2">
              <Button
                id={`${uid}-cancel`}
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  onOpenChange(false);
                }}
              >
                Cancel
              </Button>
              <Button variant="danger" disabled={!ready || busy} onClick={onConfirm}>
                {busy ? 'Working…' : 'Force destroy'}
              </Button>
            </div>
          </div>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function ExtendDialog({
  environment,
  open,
  onOpenChange,
}: {
  environment: EnvironmentDto;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const org = useOrg();
  const api = useApi();
  const toast = useToast();
  const queryClient = useQueryClient();
  const uid = useId();
  const [hours, setHours] = useState('24');
  const value = Number(hours);
  const valid = hours.trim() !== '' && Number.isInteger(value) && value >= 1 && value <= 72;
  const extend = useMutation({
    mutationFn: () => api.client.extendEnvironment(org.orgId, environment.id, { hours: value }),
    onSuccess: async () => {
      toast.push(`Expiry of ${environment.name} extended by ${String(value)} h.`);
      await queryClient.invalidateQueries({ queryKey: qk.environment(org.orgId, environment.id) });
      onOpenChange(false);
    },
  });
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!extend.isPending) onOpenChange(next);
      }}
    >
      {open ? (
        <DialogContent
          title="Extend this environment"
          description="Adds hours to the time before the environment expires."
        >
          <form
            className="mt-3 flex flex-col gap-3"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (valid && !extend.isPending) extend.mutate();
            }}
          >
            <div className="flex flex-col gap-1">
              <label htmlFor={`${uid}-hours`} className="font-medium">
                Hours to add
              </label>
              <Input
                id={`${uid}-hours`}
                type="number"
                min={1}
                max={72}
                value={hours}
                aria-invalid={!valid}
                aria-describedby={`${uid}-help`}
                onChange={(event) => {
                  setHours(event.target.value);
                }}
              />
              <p id={`${uid}-help`} className={valid ? 'text-sm text-text-muted' : 'text-sm text-danger'}>
                A whole number from 1 to 72.
              </p>
            </div>
            <MutationError error={extend.error} />
            <div className="flex justify-end gap-2">
              <Button
                variant="secondary"
                disabled={extend.isPending}
                onClick={() => {
                  onOpenChange(false);
                }}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={!valid || extend.isPending}>
                {extend.isPending ? 'Extending…' : 'Extend'}
              </Button>
            </div>
          </form>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function OverviewTab({ environment }: { environment: EnvironmentDto }) {
  const org = useOrg();
  const api = useApi();
  const active = useQuery({
    queryKey: qk.operation(org.orgId, environment.activeOperationId ?? 'none'),
    queryFn: () => api.client.getOperation(org.orgId, environment.activeOperationId ?? ''),
    enabled: environment.activeOperationId !== null,
  });
  const lastPlan = useQuery({
    queryKey: qk.plan(org.orgId, environment.lastAppliedPlanId ?? 'none'),
    queryFn: () => api.client.getPlan(org.orgId, environment.lastAppliedPlanId ?? ''),
    enabled: environment.lastAppliedPlanId !== null,
  });
  return (
    <div className="flex flex-col gap-6">
      <section aria-labelledby="endpoints-heading">
        <h2 id="endpoints-heading" className="mb-2 text-lg font-semibold">
          Endpoints
        </h2>
        <EndpointList endpoints={environment.endpoints} />
      </section>
      <section aria-labelledby="active-heading">
        <h2 id="active-heading" className="mb-2 text-lg font-semibold">
          Active operation
        </h2>
        {environment.activeOperationId === null ? (
          <p className="text-text-muted">No operation is running.</p>
        ) : (
          <QueryBoundary query={active}>
            {(op: OperationDto) => (
              <div className="flex flex-col gap-2">
                <p className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{deriveLabel(op.type)}</span>
                  <StatusBadge kind="operation" status={op.status} />
                  <OperationLink id={op.id} />
                </p>
                <OperationTimeline operation={op} compact />
              </div>
            )}
          </QueryBoundary>
        )}
      </section>
      <section aria-labelledby="applied-heading">
        <h2 id="applied-heading" className="mb-2 text-lg font-semibold">
          Last applied plan
        </h2>
        {environment.lastAppliedPlanId === null ? (
          <p className="text-text-muted">Nothing has been applied yet.</p>
        ) : (
          <QueryBoundary query={lastPlan}>
            {(plan) => (
              <p className="flex flex-wrap items-center gap-2">
                <StatusBadge kind="plan" status={plan.status} />
                <span>{plan.planningProfile}</span>
                <span className="font-mono">{plan.commitSha.slice(0, 7)}</span>
                <CostBadge cost={plan.cost} />
                <Link
                  className="underline"
                  href={`/o/${org.slug}/environments/${environment.id}/plans/${plan.id}`}
                >
                  Open this plan
                </Link>
              </p>
            )}
          </QueryBoundary>
        )}
      </section>
      {environment.openPlanId === null ? null : (
        <p>
          <Link
            className="underline"
            href={`/o/${org.slug}/environments/${environment.id}/plans/${environment.openPlanId}`}
          >
            Open the plan waiting for a decision
          </Link>
        </p>
      )}
    </div>
  );
}

function PlansTab({ environment }: { environment: EnvironmentDto }) {
  const org = useOrg();
  const api = useApi();
  const plans = useQuery({
    queryKey: qk.plans(org.orgId, environment.id),
    queryFn: () => api.client.listPlans(org.orgId, environment.id, { limit: 50 }),
  });
  return (
    <QueryBoundary query={plans}>
      {(page) =>
        page.items.length === 0 ? (
          <EmptyState
            title="No plans yet"
            description="Create a plan to deploy or update this environment."
          />
        ) : (
          <Table caption="Plans of this environment">
            <TableHead>
              <Th>Created</Th>
              <Th>Status</Th>
              <Th>Profile</Th>
              <Th>Digest</Th>
              <Th>Cost</Th>
              <Th>
                <span className="sr-only">Open</span>
              </Th>
            </TableHead>
            <tbody>
              {page.items.map((plan) => (
                <Tr key={plan.id}>
                  <th scope="row" className="px-3 py-2 text-left font-medium">
                    <Timestamp value={plan.createdAt} />
                  </th>
                  <Td>
                    <StatusBadge kind="plan" status={plan.status} />
                  </Td>
                  <Td>{plan.planningProfile}</Td>
                  <Td className="font-mono text-sm">
                    {plan.planDigest === null ? '—' : plan.planDigest.slice(0, 12)}
                  </Td>
                  <Td>
                    <CostBadge cost={plan.cost} />
                  </Td>
                  <Td>
                    <Link
                      className="underline"
                      href={`/o/${org.slug}/environments/${environment.id}/plans/${plan.id}`}
                    >
                      Open <span className="sr-only">plan from {plan.createdAt}</span>
                    </Link>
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

function ResourcesTab({ environment }: { environment: EnvironmentDto }) {
  const org = useOrg();
  const api = useApi();
  const resources = useQuery({
    queryKey: [...qk.environment(org.orgId, environment.id), 'resources'],
    queryFn: () => api.client.listEnvironmentResources(org.orgId, environment.id),
  });
  return (
    <QueryBoundary query={resources}>
      {(items) =>
        items.length === 0 ? (
          <EmptyState
            title="No resources"
            description="Resources appear here once a plan has been applied."
          />
        ) : (
          <ResourceTable resources={items} />
        )
      }
    </QueryBoundary>
  );
}

function OperationsTab({ environment }: { environment: EnvironmentDto }) {
  const org = useOrg();
  const api = useApi();
  const operations = useQuery({
    queryKey: qk.operations(org.orgId, { environmentId: environment.id }),
    queryFn: () => api.client.listOperations(org.orgId, { environmentId: environment.id, limit: 50 }),
  });
  return (
    <QueryBoundary query={operations}>
      {(page) =>
        page.items.length === 0 ? (
          <EmptyState
            title="No operations yet"
            description="Operations of this environment are listed here."
          />
        ) : (
          <Table caption="Operations of this environment">
            <TableHead>
              <Th>Operation</Th>
              <Th>Status</Th>
              <Th>Phase</Th>
              <Th>Created</Th>
            </TableHead>
            <tbody>
              {page.items.map((op) => (
                <Tr key={op.id}>
                  <th scope="row" className="px-3 py-2 text-left font-medium">
                    <Link className="underline" href={`/o/${org.slug}/operations/${op.id}`}>
                      {deriveLabel(op.type)} <span className="sr-only">{op.id}</span>
                    </Link>
                  </th>
                  <Td>
                    <StatusBadge kind="operation" status={op.status} />
                  </Td>
                  <Td>{op.phase === null ? '—' : deriveLabel(op.phase)}</Td>
                  <Td>
                    <Timestamp value={op.createdAt} />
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

function EventsTab({ environment }: { environment: EnvironmentDto }) {
  const org = useOrg();
  const api = useApi();
  const events = useQuery({
    queryKey: [...qk.environment(org.orgId, environment.id), 'events'],
    queryFn: async () => {
      const all: EventEnvelope[] = [];
      let afterSeq = 0;
      for (let page = 0; page < EVENT_PAGES; page += 1) {
        const result = await api.client.listEnvironmentEvents(org.orgId, environment.id, {
          afterSeq,
          limit: EVENT_PAGE,
        });
        all.push(...result.items);
        if (result.nextAfterSeq === null || result.items.length === 0) break;
        afterSeq = result.nextAfterSeq;
      }
      return all;
    },
  });
  return (
    <QueryBoundary query={events}>
      {(items) =>
        items.length === 0 ? (
          <EmptyState title="No events yet" description="Events of this environment are listed here." />
        ) : (
          <EventList events={items} />
        )
      }
    </QueryBoundary>
  );
}

function Detail({ environment }: { environment: EnvironmentDto }) {
  const org = useOrg();
  const api = useApi();
  const router = useRouter();
  const session = useSession();
  const queryClient = useQueryClient();
  const search = useSearchParams();
  const requestedTab = search.get('tab');
  const tab: Tab = TABS.find((t) => t === requestedTab) ?? 'overview';
  const [dialog, setDialog] = useState<Dialogs>(null);
  const [requested, setRequested] = useState<Requested | null>(null);

  const gone = environment.status === 'deleting' || environment.status === 'deleted';
  // Developers delete only what they created (AUTHZ matrix c2); admins and owners any.
  const canDelete =
    !gone &&
    environment.status !== 'needs_intervention' &&
    (roleCan(org.role, 'environments.delete') ||
      (org.role === 'developer' && environment.createdBy.id === session.user.id));
  const canExtend = !gone && roleCan(org.role, 'environments.extend');
  const canPlan = !gone && roleCan(org.role, 'plans.create');
  const canReconcile = !gone && roleCan(org.role, 'operations.reconcile');
  const canForce = environment.status !== 'deleted' && roleCan(org.role, 'environments.force_destroy');

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: qk.environment(org.orgId, environment.id) });
  };
  const requestedFrom = (text: string, operation: OperationDto | null): Requested => ({
    text,
    operationId: operation?.id ?? null,
  });
  const newPlan = useMutation({
    mutationFn: () => api.client.createPlan(org.orgId, environment.id, { prepare: true }),
    onSuccess: (plan) => {
      router.push(`/o/${org.slug}/environments/${environment.id}/plans/${plan.id}`);
    },
    onError: (error) => {
      const rejected = (error as { details?: unknown[] }).details?.find(
        (d) => (d as { code?: unknown }).code === 'plan.rejected',
      );
      const planId = (rejected as { meta?: { planId?: unknown } } | undefined)?.meta?.planId;
      if (typeof planId === 'string')
        router.push(`/o/${org.slug}/environments/${environment.id}/plans/${planId}`);
    },
  });
  const del = useMutation({
    mutationFn: () => api.client.deleteEnvironment(org.orgId, environment.id),
    onSuccess: async (result) => {
      setDialog(null);
      setRequested(
        requestedFrom(
          result.operation === null
            ? 'Deletion was requested. It runs after the current operation.'
            : 'Deletion was requested.',
          result.operation,
        ),
      );
      await refresh();
    },
  });
  const force = useMutation({
    mutationFn: () =>
      api.client.forceDestroyEnvironment(org.orgId, environment.id, { confirmName: environment.name }),
    onSuccess: async (result) => {
      setDialog(null);
      setRequested(requestedFrom('Force destroy was requested.', result.operation));
      await refresh();
    },
  });
  const reconcile = useMutation({
    mutationFn: () => api.client.reconcileEnvironment(org.orgId, environment.id),
    onSuccess: async (result) => {
      setRequested(requestedFrom('Reconcile was requested.', result.operation));
      await refresh();
    },
  });

  const hasActions = canPlan || canExtend || canDelete || canReconcile || canForce;
  const banners: ReactNode[] = [];
  if (environment.status === 'needs_intervention') {
    banners.push(
      <Banner key="ni" variant="danger" title="This environment needs intervention">
        <p>{environment.needsInterventionReason ?? 'No reason was recorded.'}</p>
      </Banner>,
    );
  }
  if (environment.updateAvailable && environment.latestCommitSha !== null) {
    banners.push(
      <Banner key="ua" variant="info" title="Update available">
        <p>New commit {environment.latestCommitSha.slice(0, 7)} available — create a plan to update.</p>
      </Banner>,
    );
  }
  if (environment.deleteRequestedAt !== null) {
    banners.push(
      <Banner key="dr" variant="warning" title="Deletion requested">
        <p>
          Deletion requested ({environment.deleteReason ?? 'no reason recorded'}) — will run after the current
          operation.
        </p>
      </Banner>,
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <LiveAnnouncer name={environment.name} status={environment.status} />
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold">{environment.name}</h1>
            <StatusBadge kind="environment" status={environment.status} />
          </div>
          {hasActions ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="secondary">
                  Actions
                  <ChevronDown aria-hidden="true" className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                {canPlan ? (
                  <DropdownMenuItem
                    onSelect={() => {
                      if (!newPlan.isPending) newPlan.mutate();
                    }}
                  >
                    New plan
                  </DropdownMenuItem>
                ) : null}
                {canExtend ? (
                  <DropdownMenuItem
                    onSelect={() => {
                      setDialog('extend');
                    }}
                  >
                    Extend…
                  </DropdownMenuItem>
                ) : null}
                {canDelete ? (
                  <DropdownMenuItem
                    onSelect={() => {
                      setDialog('delete');
                    }}
                  >
                    Delete…
                  </DropdownMenuItem>
                ) : null}
                {canReconcile ? (
                  <DropdownMenuItem
                    onSelect={() => {
                      if (!reconcile.isPending) reconcile.mutate();
                    }}
                  >
                    Reconcile
                  </DropdownMenuItem>
                ) : null}
                {canForce ? (
                  <DropdownMenuItem
                    onSelect={() => {
                      setDialog('force');
                    }}
                  >
                    Force destroy…
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
          <dt className="font-medium">Target</dt>
          <dd>
            {environment.target.name} ({environment.target.kind.replace('_', ' ')})
          </dd>
          <dt className="font-medium">Ref</dt>
          <dd>
            <span className="font-mono">
              {environment.ref.type === 'pull_request'
                ? `PR #${String(environment.ref.pullRequestNumber ?? environment.ref.name)}`
                : environment.ref.name}
            </span>
            {environment.currentCommitSha === null ? null : (
              <span className="font-mono"> @ {environment.currentCommitSha.slice(0, 7)}</span>
            )}
          </dd>
          <dt className="font-medium">Expires</dt>
          <dd>
            <ExpiryCountdown expiresAt={environment.expiresAt} status={environment.status} announce />
          </dd>
          <dt className="font-medium">Cost</dt>
          <dd>
            <CostBadge cost={environment.cost} />
          </dd>
        </dl>
      </header>

      {banners}
      <MutationError error={newPlan.error ?? reconcile.error} />
      {requested === null ? null : (
        <p role="status">
          Requested: {requested.text}
          {requested.operationId === null ? null : (
            <>
              {' '}
              Operation <OperationLink id={requested.operationId} />.
            </>
          )}{' '}
          The status above changes only when the server reports it.
        </p>
      )}

      <Tabs
        value={tab}
        onValueChange={(next) => {
          router.replace(`/o/${org.slug}/environments/${environment.id}?tab=${next}`);
        }}
      >
        <TabsList aria-label="Environment sections">
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="plans">Plans</TabsTrigger>
          <TabsTrigger value="resources">Resources</TabsTrigger>
          <TabsTrigger value="operations">Operations</TabsTrigger>
          <TabsTrigger value="events">Events</TabsTrigger>
        </TabsList>
        <TabsContent value="overview">
          <OverviewTab environment={environment} />
        </TabsContent>
        <TabsContent value="plans">
          <PlansTab environment={environment} />
        </TabsContent>
        <TabsContent value="resources">
          <ResourcesTab environment={environment} />
        </TabsContent>
        <TabsContent value="operations">
          <OperationsTab environment={environment} />
        </TabsContent>
        <TabsContent value="events">
          <EventsTab environment={environment} />
        </TabsContent>
      </Tabs>

      <ExtendDialog
        key={`extend-${String(dialog === 'extend')}`}
        environment={environment}
        open={dialog === 'extend'}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
      />
      <ConfirmDialog
        open={dialog === 'delete'}
        onOpenChange={(open) => {
          if (!open) {
            setDialog(null);
            del.reset();
          }
        }}
        title="Delete this environment?"
        description="The environment and what CloudForge created for it are destroyed. Data is not retained."
        confirmLabel="Delete environment"
        requireText={{ label: 'Type the environment name to confirm', value: environment.name }}
        busy={del.isPending}
        error={del.error === null ? undefined : <MutationError error={del.error} />}
        onConfirm={() => {
          if (!del.isPending) del.mutate();
        }}
      />
      <ForceDestroyDialog
        key={`force-${String(dialog === 'force')}`}
        environment={environment}
        open={dialog === 'force'}
        onOpenChange={(open) => {
          if (!open) {
            setDialog(null);
            force.reset();
          }
        }}
        busy={force.isPending}
        error={force.error}
        onConfirm={() => {
          if (!force.isPending) force.mutate();
        }}
      />
    </div>
  );
}

function EnvironmentDetail() {
  const org = useOrg();
  const api = useApi();
  const params = useParams<{ envId: string }>();
  const canRead = roleCan(org.role, 'environments.read');
  const environment = useQuery({
    queryKey: qk.environment(org.orgId, params.envId),
    queryFn: () => api.client.getEnvironment(org.orgId, params.envId),
    enabled: canRead,
  });
  if (!canRead) return <ForbiddenState />;
  return (
    <div className="flex flex-col gap-4">
      <p>
        <Link className="underline" href={`/o/${org.slug}/environments`}>
          Back to environments
        </Link>
      </p>
      <QueryBoundary query={environment}>{(data) => <Detail environment={data} />}</QueryBoundary>
    </div>
  );
}

/** S-13. `useSearchParams` (the tab) needs a Suspense boundary in a prerendered route. */
export default function EnvironmentDetailPage() {
  return (
    <Suspense fallback={<Skeleton className="h-40 w-full" />}>
      <EnvironmentDetail />
    </Suspense>
  );
}
