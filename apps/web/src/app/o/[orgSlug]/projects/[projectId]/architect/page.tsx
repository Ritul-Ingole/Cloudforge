'use client';

import { ApiError } from '@cloudforge/api-client';
import { DnsLabelSchema } from '@cloudforge/contracts';
import type { AiProposalDto, SpecDto, SpecRevisionDto } from '@cloudforge/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import type { SyntheticEvent } from 'react';
import { ProposalView } from '../../../../../../components/domain/ProposalView';
import { RevisionSelector } from '../../../../../../components/domain/RevisionSelector';
import { UsageMeter } from '../../../../../../components/domain/UsageMeter';
import { MutationError } from '../../../../../../components/settings/SectionState';
import { Banner } from '../../../../../../components/ui/banner';
import { Button } from '../../../../../../components/ui/button';
import { Checkbox } from '../../../../../../components/ui/Checkbox';
import { EmptyState } from '../../../../../../components/ui/empty-state';
import { ErrorState } from '../../../../../../components/ui/error-state';
import { Input } from '../../../../../../components/ui/input';
import { Select } from '../../../../../../components/ui/select';
import { Skeleton } from '../../../../../../components/ui/skeleton';
import { Textarea } from '../../../../../../components/ui/Textarea';
import { useApi } from '../../../../../../lib/api';
import { describeError } from '../../../../../../lib/errors';
import { roleCan, useOrg } from '../../../../../../lib/org-context';
import { qk } from '../../../../../../lib/query-keys';

const MAX_PROMPT_CHARS = 4000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SPEC_NAME_HELP = 'Use 2 to 32 lowercase letters, digits or hyphens, starting with a letter.';

const proposalKey = (orgId: string, id: string) => [...qk.org(orgId), 'ai-proposal', id] as const;
const usageKey = (orgId: string) => [...qk.org(orgId), 'ai-usage'] as const;

function isCode(error: unknown, code: string): boolean {
  return error instanceof ApiError && error.code === code;
}

/** "about 12 minutes" from the `retryAfterSeconds` of the error detail, or null when the API sent none. */
function retryText(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  for (const detail of error.details) {
    const seconds = (detail as { meta?: { retryAfterSeconds?: unknown } }).meta?.retryAfterSeconds;
    if (typeof seconds !== 'number') continue;
    if (seconds < 90) return `about ${String(seconds)} seconds`;
    if (seconds < 7200) return `about ${String(Math.ceil(seconds / 60))} minutes`;
    return `about ${String(Math.ceil(seconds / 3600))} hours`;
  }
  return null;
}

/** What the user sees when the Architect cannot be used, with the way to the manual flow. */
function NotAvailable({ slug, projectId, reason }: { slug: string; projectId: string; reason: string }) {
  return (
    <EmptyState
      title="The AI Architect is not available"
      description={`${reason} You can still write the spec yourself: open the Specs tab of the project and use "From analysis".`}
      action={
        <Link className="underline" href={`/o/${slug}/projects/${projectId}?tab=specs`}>
          Go to the Specs tab
        </Link>
      }
    />
  );
}

function GenerateError({ error, slug, projectId }: { error: unknown; slug: string; projectId: string }) {
  if (isCode(error, 'AI_BUDGET_EXCEEDED')) {
    const retry = retryText(error);
    return (
      <Banner variant="warning" title="The AI budget is used up">
        <p>
          {retry === null ? 'Try again later.' : `You can try again in ${retry}.`} The manual editor is always
          available.
        </p>
      </Banner>
    );
  }
  if (isCode(error, 'AI_OUTPUT_INVALID')) {
    const view = describeError(error);
    return (
      <Banner variant="danger" title="The model did not give a usable proposal">
        <p>
          The answer was invalid, even after one repair.{' '}
          <Link className="underline" href={`/o/${slug}/projects/${projectId}?tab=specs`}>
            Write the spec in the manual editor
          </Link>
          .
        </p>
        {view.requestId === null ? null : (
          <p className="text-sm text-text-muted">
            Request ID: <code className="font-mono">{view.requestId}</code>
          </p>
        )}
      </Banner>
    );
  }
  if (isCode(error, 'AI_INPUT_TOO_LARGE')) {
    return (
      <Banner variant="danger" title="The request is too large">
        <p>Shorten the prompt or pick a smaller base spec, then try again.</p>
      </Banner>
    );
  }
  if (isCode(error, 'AI_PROVIDER_UNAVAILABLE')) {
    const retry = retryText(error);
    return (
      <Banner variant="danger" title="The AI provider is not available">
        <p>{retry === null ? 'Try again later.' : `Try again in ${retry}.`}</p>
      </Banner>
    );
  }
  return <MutationError error={error} />;
}

function OpenError({ error }: { error: unknown }) {
  if (error instanceof ApiError && error.status === 409) {
    return (
      <Banner variant="danger" title="The spec could not be saved">
        <p>
          {error.code === 'VERSION_CONFLICT'
            ? 'The spec got a newer revision a moment ago. Open it in the editor again to use the latest one.'
            : error.message}
        </p>
      </Banner>
    );
  }
  return <MutationError error={error} />;
}

type OpenResult = { specId: string };

function Architect() {
  const org = useOrg();
  const api = useApi();
  const router = useRouter();
  const queryClient = useQueryClient();
  const search = useSearchParams();
  const params = useParams<{ projectId: string }>();
  const { projectId } = params;
  const base = `/o/${org.slug}/projects/${projectId}`;
  const canUse = roleCan(org.role, 'ai.use');

  const meta = useQuery({ queryKey: qk.meta, queryFn: () => api.client.getMeta(), enabled: canUse });
  const providerOn = meta.data !== undefined && meta.data.features.aiProvider !== 'disabled';
  const project = useQuery({
    queryKey: qk.project(org.orgId, projectId),
    queryFn: () => api.client.getProject(org.orgId, projectId),
    enabled: canUse && providerOn,
  });
  const usage = useQuery({
    queryKey: usageKey(org.orgId),
    queryFn: () => api.client.getAiUsage(org.orgId),
    enabled: canUse && providerOn,
    retry: false,
  });
  const specs = useQuery({
    queryKey: qk.specs(org.orgId, projectId),
    queryFn: () => api.client.listSpecs(org.orgId, projectId, { limit: 50 }),
    enabled: canUse && providerOn,
  });

  const [prompt, setPrompt] = useState('');
  const [useAnalysis, setUseAnalysis] = useState(true);
  const [baseSpecId, setBaseSpecId] = useState('');
  const [baseRevision, setBaseRevision] = useState<number | null>(null);
  const [specName, setSpecName] = useState('');

  const revisions = useQuery({
    queryKey: qk.specRevisions(org.orgId, baseSpecId),
    queryFn: () => api.client.listSpecRevisions(org.orgId, baseSpecId, { limit: 50 }),
    enabled: baseSpecId !== '',
  });

  const proposalParam = search.get('proposal');
  const analysisParam = search.get('analysis');
  const proposalId = proposalParam !== null && UUID.test(proposalParam) ? proposalParam : null;
  const analysisInUrl = analysisParam !== null && UUID.test(analysisParam) ? analysisParam : null;
  const proposal = useQuery({
    queryKey: proposalKey(org.orgId, proposalId ?? 'none'),
    queryFn: ({ signal }) => api.client.getArchitectProposal(org.orgId, proposalId ?? '', signal),
    enabled: canUse && providerOn && proposalId !== null,
    retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 2,
  });

  const abortRef = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  const generate = useMutation({
    mutationFn: async (input: {
      body: Parameters<typeof api.client.createArchitectProposal>[1];
      analysisId: string | null;
    }) => {
      const controller = new AbortController();
      abortRef.current = controller;
      const data = await api.client.createArchitectProposal(org.orgId, input.body, controller.signal);
      return { data, analysisId: input.analysisId };
    },
    onSuccess: ({ data, analysisId }) => {
      queryClient.setQueryData(proposalKey(org.orgId, data.id), data);
      const query = new URLSearchParams({ proposal: data.id });
      if (analysisId !== null) query.set('analysis', analysisId);
      router.replace(`${base}/architect?${query.toString()}`, { scroll: false });
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: usageKey(org.orgId) });
    },
  });

  const open = useMutation({
    mutationFn: async (input: { proposal: AiProposalDto }): Promise<OpenResult> => {
      const yaml = input.proposal.specYaml;
      if (yaml === null) throw new Error('The proposal has no spec.');
      if (baseSpecId === '') {
        const created = await api.client.createSpec(org.orgId, projectId, {
          name: specName,
          aiProposalId: input.proposal.id,
        });
        return { specId: created.spec.id };
      }
      // The latest revision is read at click time, so the new revision lands on top of the current one.
      const spec = await api.client.getSpec(org.orgId, baseSpecId);
      await api.client.createSpecRevision(org.orgId, baseSpecId, {
        baseRevision: spec.latestRevision,
        contentYaml: yaml,
        aiProposalId: input.proposal.id,
      });
      return { specId: baseSpecId };
    },
    onSuccess: ({ specId }) => {
      void queryClient.invalidateQueries({ queryKey: qk.specs(org.orgId, projectId) });
      router.push(`${base}/specs/${specId}`);
    },
  });

  if (!canUse) {
    return (
      <NotAvailable
        slug={org.slug}
        projectId={projectId}
        reason="Using the AI Architect needs the ai.use permission."
      />
    );
  }
  if (meta.isPending) return <Skeleton className="h-40 w-full" />;
  if (meta.error !== null) {
    const view = describeError(meta.error);
    return <ErrorState title={view.title} message={view.message} requestId={view.requestId} />;
  }
  if (!providerOn || isCode(usage.error, 'AI_DISABLED') || isCode(generate.error, 'AI_DISABLED')) {
    return (
      <NotAvailable
        slug={org.slug}
        projectId={projectId}
        reason="AI is turned off for this deployment or this organization."
      />
    );
  }

  const specList: SpecDto[] = specs.data?.items.filter((s) => s.archivedAt === null) ?? [];
  const chosenSpec = specList.find((s) => s.id === baseSpecId);
  const revisionList: SpecRevisionDto[] = revisions.data?.items ?? [];
  const selectedRevision = baseRevision ?? revisionList[0]?.revision ?? null;
  const selectedRevisionRow = revisionList.find((r) => r.revision === selectedRevision);
  const latestAnalysis = project.data?.latestAnalysis ?? null;
  const analysisReady = latestAnalysis !== null && latestAnalysis.status === 'succeeded';
  const trimmed = prompt.trim();
  const generating = generate.isPending;
  const canGenerate = trimmed.length > 0 && prompt.length <= MAX_PROMPT_CHARS && !generating;

  function submit(event: SyntheticEvent): void {
    event.preventDefault();
    if (!canGenerate) return;
    const analysisId = useAnalysis && analysisReady ? latestAnalysis.id : null;
    generate.mutate({
      analysisId,
      body: {
        projectId,
        prompt: trimmed,
        ...(analysisId === null ? {} : { analysisId }),
        ...(baseSpecId !== '' && selectedRevisionRow !== undefined
          ? { baseSpecRevisionId: selectedRevisionRow.id }
          : {}),
      },
    });
  }

  function discard(): void {
    generate.reset();
    open.reset();
    router.replace(`${base}/architect`);
  }

  const evidenceHref = (id: string): string | null =>
    analysisInUrl === null || id === 'user' ? null : `${base}/analyses/${analysisInUrl}#evidence-${id}`;

  const shown = proposal.data;
  const missing =
    proposalId === null && proposalParam !== null
      ? true
      : isCode(proposal.error, 'NOT_FOUND') ||
        (proposal.error instanceof ApiError && proposal.error.status === 404) ||
        (shown !== undefined && shown.projectId !== projectId);

  const nameCheck = DnsLabelSchema.safeParse(specName);
  const newSpec = baseSpecId === '';
  const latest = chosenSpec?.latestRevision ?? null;
  const stale = !newSpec && selectedRevision !== null && latest !== null && selectedRevision !== latest;
  const canOpen =
    shown !== undefined &&
    shown.specYaml !== null &&
    !open.isPending &&
    (newSpec ? nameCheck.success : selectedRevision !== null);

  return (
    <div className="flex flex-col gap-4">
      <p>
        <Link className="underline" href={`${base}?tab=specs`}>
          Back to the project
        </Link>
      </p>
      <h1 className="text-2xl font-semibold">AI Architect</h1>
      <Banner variant="info">
        <p>
          AI proposals are drafts. Nothing is deployed until you save a spec, create a plan and approve it.
        </p>
      </Banner>
      {usage.data === undefined ? null : <UsageMeter usage={usage.data} />}

      <form className="flex flex-col gap-3" onSubmit={submit}>
        <div className="flex flex-col gap-1">
          <label htmlFor="architect-prompt" className="font-medium">
            Describe the environment
          </label>
          <Textarea
            id="architect-prompt"
            value={prompt}
            aria-describedby="architect-counter"
            aria-invalid={prompt.length > MAX_PROMPT_CHARS}
            onChange={(event) => {
              setPrompt(event.target.value);
            }}
          />
          <p
            id="architect-counter"
            className={prompt.length > MAX_PROMPT_CHARS ? 'text-sm text-danger' : 'text-sm text-text-muted'}
          >
            {String(prompt.length)}/{String(MAX_PROMPT_CHARS)}
            {prompt.length > MAX_PROMPT_CHARS
              ? ' characters. Shorten the prompt to generate a proposal.'
              : ''}
          </p>
        </div>

        <fieldset className="flex flex-col gap-2">
          <legend className="font-medium">Context</legend>
          {analysisReady ? (
            <Checkbox
              label="Use the latest analysis of this project"
              checked={useAnalysis}
              onCheckedChange={setUseAnalysis}
            />
          ) : (
            <p className="text-sm text-text-muted">
              This project has no finished analysis, so the proposal has no analysis to ground it.
            </p>
          )}
          <div className="flex flex-col gap-1">
            <label htmlFor="architect-base-spec">Base spec</label>
            <Select
              id="architect-base-spec"
              value={baseSpecId}
              onChange={(event) => {
                setBaseSpecId(event.target.value);
                setBaseRevision(null);
              }}
            >
              <option value="">None (create a new spec)</option>
              {specList.map((spec) => (
                <option key={spec.id} value={spec.id}>
                  {spec.name}
                </option>
              ))}
            </Select>
          </div>
          {baseSpecId === '' || revisionList.length === 0 || selectedRevision === null ? null : (
            <RevisionSelector revisions={revisionList} value={selectedRevision} onSelect={setBaseRevision} />
          )}
        </fieldset>

        <div className="flex items-center gap-3">
          <Button type="submit" disabled={!canGenerate}>
            {generating ? 'Generating…' : 'Generate proposal'}
          </Button>
          <p role="status" className="text-sm text-text-muted">
            {generating ? 'Generating a proposal…' : ''}
          </p>
        </div>
        {generate.error === null ? null : (
          <GenerateError error={generate.error} slug={org.slug} projectId={projectId} />
        )}
      </form>

      {proposalParam === null ? null : missing ? (
        <ErrorState
          title="Proposal not found or expired"
          message="Proposals are kept for 30 days and belong to one project. Generate a new one."
          onRetry={discard}
        />
      ) : proposal.error !== null ? (
        <ErrorState
          title={describeError(proposal.error).title}
          message={describeError(proposal.error).message}
          requestId={describeError(proposal.error).requestId}
          onRetry={() => {
            void proposal.refetch();
          }}
        />
      ) : shown === undefined ? (
        <Skeleton className="h-40 w-full" />
      ) : (
        <div className="flex flex-col gap-4">
          <ProposalView proposal={shown} evidenceHref={evidenceHref} />
          <section aria-labelledby="open-heading" className="flex flex-col gap-3">
            <h2 id="open-heading" className="text-lg font-semibold">
              Use this proposal
            </h2>
            {newSpec ? (
              <div className="flex flex-col gap-1">
                <label htmlFor="architect-spec-name">Name of the new spec</label>
                <Input
                  id="architect-spec-name"
                  value={specName}
                  aria-invalid={specName !== '' && !nameCheck.success}
                  aria-describedby="architect-spec-name-help"
                  onChange={(event) => {
                    setSpecName(event.target.value);
                  }}
                />
                <p
                  id="architect-spec-name-help"
                  className={
                    specName !== '' && !nameCheck.success ? 'text-sm text-danger' : 'text-sm text-text-muted'
                  }
                >
                  {SPEC_NAME_HELP}
                </p>
              </div>
            ) : (
              <p>
                This adds a new revision to the spec <strong>{chosenSpec?.name ?? ''}</strong>.
              </p>
            )}
            {stale ? (
              <Banner variant="warning">
                <p>
                  This creates revision {String(latest + 1)} from a proposal based on revision{' '}
                  {String(selectedRevision)}. Changes in {String(selectedRevision + 1)} to {String(latest)}{' '}
                  are not included.
                </p>
              </Banner>
            ) : null}
            {shown.specYaml === null ? (
              <p className="text-sm text-text-muted">This proposal has no spec to open in the editor.</p>
            ) : null}
            <OpenError error={open.error} />
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={!canOpen}
                onClick={() => {
                  if (canOpen) open.mutate({ proposal: shown });
                }}
              >
                {open.isPending ? 'Opening…' : 'Open in editor'}
              </Button>
              <Button variant="secondary" onClick={discard}>
                Discard
              </Button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

/** S-10. `useSearchParams` needs a Suspense boundary in a prerendered route. */
export default function ArchitectPage() {
  return (
    <Suspense fallback={<Skeleton className="h-40 w-full" />}>
      <Architect />
    </Suspense>
  );
}
