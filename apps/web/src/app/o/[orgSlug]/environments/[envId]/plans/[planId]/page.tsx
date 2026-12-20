'use client';

import { ApiError } from '@cloudforge/api-client';
import type { EnvironmentDto, PlanDto } from '@cloudforge/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { AlternativesTable } from '../../../../../../../components/domain/AlternativesTable';
import { ApprovalDialog } from '../../../../../../../components/domain/ApprovalDialog';
import { ChangeSummary } from '../../../../../../../components/domain/ChangeSummary';
import { CostBadge } from '../../../../../../../components/domain/CostBadge';
import { CostTable } from '../../../../../../../components/domain/CostTable';
import { ExpiryCountdown } from '../../../../../../../components/domain/ExpiryCountdown';
import { PermissionGate } from '../../../../../../../components/domain/PermissionGate';
import { PlanGraph, PlanResources } from '../../../../../../../components/domain/PlanGraph';
import { PolicyResultList } from '../../../../../../../components/domain/PolicyResultList';
import { StatusBadge } from '../../../../../../../components/domain/StatusBadge';
import {
  ForbiddenState,
  MutationError,
  QueryBoundary,
} from '../../../../../../../components/settings/SectionState';
import { Banner } from '../../../../../../../components/ui/banner';
import { Button } from '../../../../../../../components/ui/button';
import { ConfirmDialog } from '../../../../../../../components/ui/ConfirmDialog';
import { CopyButton } from '../../../../../../../components/ui/copy-button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../../../../../components/ui/Tabs';
import { Timestamp } from '../../../../../../../components/ui/timestamp';
import { useOrgEvents } from '../../../../../../../lib/use-org-events';
import { useApi } from '../../../../../../../lib/api';
import { roleCan, useOrg } from '../../../../../../../lib/org-context';
import { qk } from '../../../../../../../lib/query-keys';
import {
  blockingIssues,
  canOfferApproval,
  parsePlanDocument,
  parsePolicy,
} from '../../../../../../../lib/plan-document';
import type { ParsedPlan } from '../../../../../../../lib/plan-document';

type Requested = { text: string; operationId: string | null };

/** The current time, refreshed every 30 s, so "expired" is decided from state and not from the render. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 30_000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  return now;
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h2 id={id} className="text-lg font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

function PlanBody({ plan, environment }: { plan: PlanDto; environment: EnvironmentDto }) {
  const org = useOrg();
  const api = useApi();
  const router = useRouter();
  const queryClient = useQueryClient();
  const parsed: ParsedPlan = parsePlanDocument(plan.document);
  const [approving, setApproving] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [requested, setRequested] = useState<Requested | null>(null);
  const kind = environment.target.kind;

  const targets = useQuery({
    queryKey: qk.targets(org.orgId),
    queryFn: () => api.client.listTargets(org.orgId),
    enabled: kind === 'aws',
    retry: false,
  });
  const targetConfig = targets.data?.find((t) => t.id === environment.target.id)?.config;
  const accountId = targetConfig?.kind === 'aws' ? targetConfig.accountId : null;

  const prepareOp = useQuery({
    queryKey: [...qk.plan(org.orgId, plan.id), 'prepare-operation'],
    queryFn: () =>
      api.client.listOperations(org.orgId, { environmentId: environment.id, type: 'prepare', limit: 10 }),
    enabled: plan.status === 'preparing',
  });
  const preparingOperation = prepareOp.data?.items.find((o) => o.planId === plan.id) ?? null;

  const reload = async () => {
    await queryClient.invalidateQueries({ queryKey: qk.plan(org.orgId, plan.id) });
    await queryClient.invalidateQueries({ queryKey: qk.environment(org.orgId, environment.id) });
  };

  const prepare = useMutation({
    mutationFn: () => api.client.preparePlan(org.orgId, plan.id),
    onSuccess: async (result) => {
      setRequested({ text: 'Preparing was requested.', operationId: result.operation.id });
      await reload();
    },
  });
  const cancel = useMutation({
    mutationFn: () => api.client.cancelPlan(org.orgId, plan.id),
    onSuccess: reload,
  });
  const apply = useMutation({
    mutationFn: (approvalId: string) => api.client.applyPlan(org.orgId, plan.id, { approvalId }),
    onSuccess: async (result) => {
      setRequested({ text: 'Apply was requested.', operationId: result.operation.id });
      await reload();
    },
  });
  const revoke = useMutation({
    mutationFn: (approvalId: string) => api.client.revokeApproval(org.orgId, approvalId),
    onSuccess: async () => {
      setRevoking(false);
      setRequested(null);
      await reload();
    },
  });
  const [replanning, setReplanning] = useState<string | null>(null);
  const replan = useMutation({
    mutationFn: (profile: string) =>
      api.client.createPlan(org.orgId, environment.id, {
        planningProfile: profile === 'balanced' ? 'balanced' : 'minimal-cost',
        prepare: true,
      }),
    onMutate: (profile) => {
      setReplanning(profile);
    },
    onSuccess: (created) => {
      router.push(`/o/${org.slug}/environments/${environment.id}/plans/${created.id}`);
    },
    onError: (error) => {
      setReplanning(null);
      const rejected =
        error instanceof ApiError && error.status === 422
          ? error.details.find((d) => (d as { code?: unknown }).code === 'plan.rejected')
          : undefined;
      const planId = (rejected as { meta?: { planId?: unknown } } | undefined)?.meta?.planId;
      if (typeof planId === 'string')
        router.push(`/o/${org.slug}/environments/${environment.id}/plans/${planId}`);
    },
  });

  const now = useNow();
  const executionPlan = plan.executionPlan;
  const executionExpired = executionPlan !== null && Date.parse(executionPlan.expiresAt) <= now;
  const approveBlocked: string | null =
    plan.status === 'expired'
      ? 'This plan expired and can no longer be approved. Create a new plan.'
      : plan.status === 'superseded'
        ? 'A newer plan replaced this one, so it can no longer be approved.'
        : executionPlan === null
          ? 'The plan has not been prepared yet.'
          : executionPlan.status !== 'accepted'
            ? 'The execution plan was rejected, so it cannot be approved.'
            : executionExpired
              ? 'The execution plan expired. Create a new plan to prepare it again.'
              : null;
  const issues = blockingIssues(parsed);
  const firstIssue = issues[0];
  const editSpecHref = `/o/${org.slug}/projects/${environment.projectId}/specs/${environment.spec.id}`;
  const showApprove =
    plan.status === 'awaiting_approval' || plan.status === 'expired' || plan.status === 'superseded';

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-semibold">Plan for {environment.name}</h1>
          <StatusBadge kind="plan" status={plan.status} />
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
          <dt className="font-medium">Environment</dt>
          <dd className="flex flex-wrap items-center gap-2">
            <span className="font-mono">{environment.name}</span>
            <StatusBadge kind="environment" status={environment.status} />
          </dd>
          <dt className="font-medium">Action</dt>
          <dd>{plan.action === 'create' ? 'Create' : 'Update'}</dd>
          <dt className="font-medium">Profile</dt>
          <dd>{plan.planningProfile}</dd>
          <dt className="font-medium">Commit</dt>
          <dd className="font-mono">{plan.commitSha.slice(0, 7)}</dd>
          <dt className="font-medium">Created</dt>
          <dd>
            <Timestamp value={plan.createdAt} />
          </dd>
          <dt className="font-medium">Cost</dt>
          <dd>
            <CostBadge cost={plan.cost} />
          </dd>
          <dt className="font-medium">Plan digest</dt>
          <dd className="flex flex-wrap items-center gap-2">
            {plan.planDigest === null ? (
              <span className="text-text-muted">Not available</span>
            ) : (
              <>
                <code className="break-all font-mono text-sm">{plan.planDigest}</code>
                <CopyButton value={plan.planDigest} label="Copy digest" />
              </>
            )}
          </dd>
        </dl>
        <details className="text-sm">
          <summary className="cursor-pointer font-medium">Versions</summary>
          <ul className="mt-1">
            <li>Compiler {plan.versions.compiler}</li>
            <li>Catalog {plan.versions.catalog}</li>
            <li>Policy {plan.versions.policy}</li>
            <li>Pricing {plan.versions.pricing}</li>
          </ul>
        </details>
      </header>

      {plan.statusReason === null ? null : (
        <Banner variant={plan.status === 'failed' ? 'danger' : 'info'} title="Status reason">
          <p>{plan.statusReason}</p>
        </Banner>
      )}

      <section aria-label="Next step" className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-3">
          {plan.status === 'compiled' ? (
            <PermissionGate permission="plans.create">
              <Button
                disabled={prepare.isPending}
                onClick={() => {
                  if (!prepare.isPending) prepare.mutate();
                }}
              >
                {prepare.isPending ? 'Requesting…' : 'Prepare'}
              </Button>
            </PermissionGate>
          ) : null}
          {plan.status === 'preparing' ? (
            <>
              <span>
                Preparing the plan
                {preparingOperation === null ? null : (
                  <>
                    {' '}
                    (operation{' '}
                    <Link
                      className="font-mono underline"
                      href={`/o/${org.slug}/operations/${preparingOperation.id}`}
                    >
                      {preparingOperation.id}
                    </Link>
                    )
                  </>
                )}
                .
              </span>
              <PermissionGate permission="plans.cancel">
                <Button
                  variant="secondary"
                  disabled={cancel.isPending}
                  onClick={() => {
                    if (!cancel.isPending) cancel.mutate();
                  }}
                >
                  {cancel.isPending ? 'Cancelling…' : 'Cancel'}
                </Button>
              </PermissionGate>
            </>
          ) : null}
          {showApprove ? (
            canOfferApproval(org.role, kind) ? (
              <div className="flex flex-col gap-1">
                <Button
                  disabled={approveBlocked !== null}
                  aria-describedby={approveBlocked === null ? undefined : 'approve-blocked'}
                  onClick={() => {
                    setApproving(true);
                  }}
                >
                  Review and approve
                </Button>
                {approveBlocked === null ? null : (
                  <span id="approve-blocked" className="text-sm text-text-muted">
                    {approveBlocked}
                  </span>
                )}
              </div>
            ) : (
              <span className="text-text-muted">
                {kind === 'aws'
                  ? 'Approving AWS changes needs the plans.approve_aws permission.'
                  : 'Your role cannot approve plans.'}
              </span>
            )
          ) : null}
          {plan.status === 'approved' ? (
            <>
              <span>
                Approved
                {plan.activeApproval === null ? '' : ` until `}
                {plan.activeApproval === null ? null : <Timestamp value={plan.activeApproval.expiresAt} />}.
              </span>
              <PermissionGate permission="plans.create">
                <Button
                  disabled={apply.isPending || plan.activeApproval === null}
                  onClick={() => {
                    if (plan.activeApproval !== null && !apply.isPending)
                      apply.mutate(plan.activeApproval.id);
                  }}
                >
                  {apply.isPending ? 'Requesting…' : 'Apply'}
                </Button>
              </PermissionGate>
              {plan.activeApproval === null ? null : (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setRevoking(true);
                  }}
                >
                  Revoke approval
                </Button>
              )}
            </>
          ) : null}
        </div>
        {requested === null ? null : (
          <p role="status">
            Requested: {requested.text}
            {requested.operationId === null ? null : (
              <>
                {' '}
                Operation{' '}
                <Link
                  className="font-mono underline"
                  href={`/o/${org.slug}/operations/${requested.operationId}`}
                >
                  {requested.operationId}
                </Link>
                .
              </>
            )}{' '}
            The status above changes only when the server reports it.
          </p>
        )}
        <MutationError error={prepare.error ?? cancel.error ?? apply.error ?? revoke.error ?? replan.error} />
      </section>

      {plan.status === 'rejected' || parsed.status === 'rejected' ? (
        <Section id="rejected" title="This plan was rejected">
          {issues.length === 0 ? (
            <p className="text-text-muted">The plan was rejected. No issue details are available.</p>
          ) : (
            <ul className="list-disc pl-5">
              {issues.map((issue) => (
                <li key={`${issue.code}-${issue.path ?? ''}-${issue.message}`}>
                  <code className="font-mono text-sm">{issue.code}</code> {issue.message}
                  {issue.path === null ? null : <span className="text-text-muted"> ({issue.path})</span>}
                </li>
              ))}
            </ul>
          )}
          <PermissionGate permission="specs.write">
            <p>
              <Link className="underline" href={editSpecHref}>
                Edit spec
              </Link>
              {firstIssue?.path === null || firstIssue === undefined
                ? ''
                : ` (first issue at ${firstIssue.path})`}
            </p>
          </PermissionGate>
        </Section>
      ) : null}

      <Section id="graph" title="Graph">
        <Tabs defaultValue="graph">
          <TabsList aria-label="Graph views">
            <TabsTrigger value="graph">Graph</TabsTrigger>
            <TabsTrigger value="resources">Resources</TabsTrigger>
          </TabsList>
          <TabsContent value="graph">
            <PlanGraph graph={parsed.graph} />
          </TabsContent>
          <TabsContent value="resources">
            <PlanResources resources={parsed.selected?.resources ?? []} />
          </TabsContent>
        </Tabs>
      </Section>

      <Section id="cost" title="Cost">
        <CostTable cost={parsed.selected?.cost ?? null} ttlHours={parsed.inputs?.ttlHours ?? null} />
      </Section>

      <Section id="policy" title="Policy">
        <PolicyResultList results={parsed.selected?.policy ?? []} />
      </Section>

      <Section id="alternatives" title="Alternatives">
        <AlternativesTable
          selected={parsed.selected}
          alternatives={parsed.alternatives}
          pendingProfile={replanning}
          replanDisabledReason={
            ['deleting', 'deleted'].includes(environment.status)
              ? 'The environment is being deleted.'
              : environment.activeOperationId !== null
                ? 'The environment is busy with another operation.'
                : null
          }
          onReplan={
            roleCan(org.role, 'plans.create')
              ? (profile) => {
                  replan.mutate(profile);
                }
              : null
          }
        />
      </Section>

      <Section id="explanations" title="Explanations">
        {parsed.explanations.length === 0 ? (
          <p className="text-text-muted">No explanations are available.</p>
        ) : (
          <ul className="list-disc pl-5">
            {parsed.explanations.map((e) => (
              <li key={`${e.subject}-${e.code}-${e.text}`}>{e.text}</li>
            ))}
          </ul>
        )}
      </Section>

      <Section id="execution" title="Execution plan">
        {executionPlan === null ? (
          <p className="text-text-muted">
            {plan.status === 'rejected'
              ? 'A rejected plan has no execution plan.'
              : 'The execution plan appears after the plan is prepared.'}
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            <p className="flex flex-wrap items-center gap-2">
              <span className="font-medium">Digest</span>
              <code className="break-all font-mono text-sm">{executionPlan.executionPlanDigest}</code>
              <CopyButton value={executionPlan.executionPlanDigest} label="Copy digest" />
            </p>
            <p className="flex flex-wrap items-center gap-2">
              <span className="font-medium">Expires</span>
              <ExpiryCountdown expiresAt={executionPlan.expiresAt} />
              <span className="text-text-muted">({executionPlan.status})</span>
            </p>
            <ChangeSummary summary={executionPlan.changeSummary} conformance={executionPlan.conformance} />
            <div>
              <h3 className="font-semibold">Execution policy</h3>
              <PolicyResultList results={parsePolicy(executionPlan.policyResult)} />
            </div>
            <div>
              <h3 className="font-semibold">Image digests</h3>
              {Object.keys(executionPlan.imageDigests).length === 0 ? (
                <p className="text-text-muted">No images are pinned by this plan.</p>
              ) : (
                <ul>
                  {Object.entries(executionPlan.imageDigests)
                    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                    .map(([component, digest]) => (
                      <li key={component}>
                        <span className="font-medium">{component}</span>{' '}
                        <code className="break-all font-mono text-sm">{digest}</code>
                      </li>
                    ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </Section>

      <ApprovalDialog
        plan={plan}
        targetKind={kind}
        accountId={accountId}
        open={approving}
        onOpenChange={setApproving}
        onReload={() => {
          setApproving(false);
          void reload();
        }}
        onApproved={(result) => {
          setApproving(false);
          setRequested({
            text:
              result.operation === null
                ? 'The plan is approved. Apply it when you are ready.'
                : 'The plan is approved. Applying was requested.',
            operationId: result.operation?.id ?? null,
          });
          void reload();
        }}
      />
      <ConfirmDialog
        open={revoking}
        onOpenChange={setRevoking}
        title="Revoke this approval?"
        description="The plan goes back to awaiting approval if its execution plan is still fresh."
        confirmLabel="Revoke approval"
        busy={revoke.isPending}
        error={revoke.error === null ? undefined : <MutationError error={revoke.error} />}
        onConfirm={() => {
          if (plan.activeApproval !== null) revoke.mutate(plan.activeApproval.id);
        }}
      />
    </div>
  );
}

/** S-14. Status comes from the server: an accepted request is shown as "Requested", never as done. */
export default function PlanReviewPage() {
  const org = useOrg();
  const api = useApi();
  const params = useParams<{ envId: string; planId: string }>();
  const realtime = useOrgEvents();
  const canRead = roleCan(org.role, 'environments.read');
  const plan = useQuery({
    queryKey: qk.plan(org.orgId, params.planId),
    queryFn: () => api.client.getPlan(org.orgId, params.planId),
    enabled: canRead,
    // While the event stream is live, events refetch the plan; otherwise poll while it is changing.
    refetchInterval: (q) =>
      realtime !== 'live' && (q.state.data?.status === 'preparing' || q.state.data?.status === 'applying')
        ? 2000
        : false,
  });
  const environment = useQuery({
    queryKey: qk.environment(org.orgId, plan.data?.environmentId ?? 'none'),
    queryFn: () => api.client.getEnvironment(org.orgId, plan.data?.environmentId ?? ''),
    enabled: canRead && plan.data !== undefined,
  });
  if (!canRead) return <ForbiddenState />;
  return (
    <div className="flex flex-col gap-4">
      <p>
        <Link className="underline" href={`/o/${org.slug}/environments`}>
          Back to environments
        </Link>
      </p>
      <QueryBoundary query={plan}>
        {(planData) =>
          planData.environmentId !== params.envId ? (
            <Banner variant="danger" title="Not found">
              <p>This plan does not belong to this environment.</p>
            </Banner>
          ) : (
            <QueryBoundary query={environment}>
              {(env) => <PlanBody plan={planData} environment={env} />}
            </QueryBoundary>
          )
        }
      </QueryBoundary>
    </div>
  );
}
