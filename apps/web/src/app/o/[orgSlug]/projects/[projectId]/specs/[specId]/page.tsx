'use client';

import { ApiError } from '@cloudforge/api-client';
import type { SpecDto, SpecRevisionDto, SpecValidationResultDto } from '@cloudforge/contracts';
import { parseSpecYaml } from '@cloudforge/spec';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { EditorSelection, EditorView } from '@uiw/react-codemirror';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { IssueList } from '../../../../../../../components/domain/IssueList';
import type { ListedIssue } from '../../../../../../../components/domain/IssueList';
import { LineDiff } from '../../../../../../../components/domain/LineDiff';
import { RevisionSelector } from '../../../../../../../components/domain/RevisionSelector';
import { SpecEditor } from '../../../../../../../components/domain/SpecEditor';
import { SpecForm } from '../../../../../../../components/domain/SpecForm';
import { useAnnounce } from '../../../../../../../components/shell/live-region';
import {
  ForbiddenState,
  MutationError,
  QueryBoundary,
} from '../../../../../../../components/settings/SectionState';
import { Banner } from '../../../../../../../components/ui/banner';
import { Button, buttonVariants } from '../../../../../../../components/ui/button';
import { ConfirmDialog } from '../../../../../../../components/ui/ConfirmDialog';
import { Dialog, DialogContent } from '../../../../../../../components/ui/dialog';
import { Skeleton } from '../../../../../../../components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../../../../../components/ui/Tabs';
import { useApi } from '../../../../../../../lib/api';
import { roleCan, useOrg } from '../../../../../../../lib/org-context';
import { qk } from '../../../../../../../lib/query-keys';
import {
  MAX_SPEC_BYTES,
  TOO_LARGE_MESSAGE,
  applyFormPatch,
  locateIssue,
  minimalChange,
  readFormValues,
  utf8Length,
} from '../../../../../../../lib/yaml-positions';
import type { IssueLike, SpecFormPatch } from '../../../../../../../lib/yaml-positions';

const VALIDATE_DELAY_MS = 500;
type TabName = 'form' | 'issues' | 'normalized';

/** Instant feedback from the same parser the server uses. The server answer replaces it. */
function localIssues(text: string): IssueLike[] {
  const parsed = parseSpecYaml(text);
  return parsed.ok ? parsed.warnings : parsed.issues;
}

type ServerAnswer = { text: string; result: SpecValidationResultDto | null };

function latestFromConflict(error: unknown): number | null {
  if (!(error instanceof ApiError) || error.code !== 'VERSION_CONFLICT') return null;
  for (const detail of error.details) {
    const meta = (detail as { meta?: { latestRevision?: unknown } }).meta;
    if (typeof meta?.latestRevision === 'number') return meta.latestRevision;
  }
  return null;
}

function ConflictDialog({
  specId,
  latest,
  mine,
  saving,
  error,
  onOpenLatest,
  onOverwrite,
  onClose,
}: {
  specId: string;
  latest: number;
  mine: string;
  saving: boolean;
  error: unknown;
  onOpenLatest: () => void;
  onOverwrite: () => void;
  onClose: () => void;
}) {
  const org = useOrg();
  const api = useApi();
  const revision = useQuery({
    queryKey: qk.specRevision(org.orgId, specId, latest),
    queryFn: () => api.client.getSpecRevision(org.orgId, specId, latest),
  });
  const title = `A newer revision exists (r${String(latest)}). Open it or overwrite?`;
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
    >
      <DialogContent
        title={title}
        description="Review the differences first. Opening the newer revision discards your edits. Overwriting saves your text on top of it."
      >
        <div className="mt-3 flex flex-col gap-3">
          {revision.data === undefined ? (
            <p aria-busy={revision.isPending}>
              {revision.isPending ? 'Loading the newer revision…' : 'The newer revision could not be loaded.'}
            </p>
          ) : (
            <LineDiff
              latest={revision.data.contentYaml}
              mine={mine}
              latestLabel={`Latest (r${String(latest)})`}
              mineLabel="Your text"
            />
          )}
          <MutationError error={error} />
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" disabled={saving} onClick={onClose}>
              Cancel
            </Button>
            <Button variant="secondary" disabled={saving} onClick={onOpenLatest}>
              Open r{String(latest)}
            </Button>
            <Button disabled={revision.data === undefined || saving} onClick={onOverwrite}>
              {saving ? 'Saving…' : 'Overwrite'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Workspace({
  spec,
  revisions,
  initial,
  latestAtMount,
  onOpenLatest,
}: {
  spec: SpecDto;
  revisions: SpecRevisionDto[];
  initial: SpecRevisionDto | null;
  latestAtMount: number;
  onOpenLatest: () => Promise<void>;
}) {
  const org = useOrg();
  const api = useApi();
  const router = useRouter();
  const queryClient = useQueryClient();
  const announce = useAnnounce();
  const viewRef = useRef<EditorView | null>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  const basePath = `/o/${org.slug}/projects/${spec.projectId}/specs/${spec.id}`;

  const isOld = initial !== null && initial.revision < latestAtMount;
  const canWrite = roleCan(org.role, 'specs.write');
  const readOnly = isOld || !canWrite;

  const [text, setText] = useState(initial?.contentYaml ?? '');
  const [saved, setSaved] = useState({ revision: initial?.revision ?? 0, text: initial?.contentYaml ?? '' });
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [tab, setTab] = useState<TabName>('form');
  const [server, setServer] = useState<ServerAnswer | null>(null);
  const [lastNormalized, setLastNormalized] = useState<SpecValidationResultDto | null>(null);
  const [conflict, setConflict] = useState<number | null>(null);
  const [pendingNav, setPendingNav] = useState<(() => void) | null>(null);

  const dirty = text !== saved.text;

  // Debounced server validation. A new edit aborts the previous request, and an aborted request
  // never shows an error.
  useEffect(() => {
    if (text.trim() === '' || utf8Length(text) > MAX_SPEC_BYTES) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api.client
        .validateSpec(org.orgId, { contentYaml: text, projectId: spec.projectId }, controller.signal)
        .then((result) => {
          if (controller.signal.aborted) return;
          setServer({ text, result });
          if (result.normalized !== null) setLastNormalized(result);
        })
        .catch(() => {
          if (!controller.signal.aborted) setServer({ text, result: null });
        });
    }, VALIDATE_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api.client, org.orgId, spec.projectId, text]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => {
      window.removeEventListener('beforeunload', warn);
    };
  }, [dirty]);

  const tooLarge = utf8Length(text) > MAX_SPEC_BYTES;
  const answer = server?.text === text ? server : null;
  const checking = !tooLarge && text.trim() !== '' && answer === null;
  const local = useMemo(() => localIssues(text), [text]);
  // The server answer for the same text replaces the local issues; an answer for older text is ignored.
  const issues: IssueLike[] = answer?.result ? answer.result.issues : local;
  const positioned = useMemo(
    () => issues.map((issue) => ({ issue, ...locateIssue(text, issue) })),
    [issues, text],
  );
  const markers = useMemo(
    () =>
      positioned.map(({ issue, offset }) => ({ offset, severity: issue.severity, message: issue.message })),
    [positioned],
  );
  const listed: ListedIssue[] = useMemo(
    () =>
      positioned.map(({ issue, line, column }, index) => ({
        key: `${issue.code}:${issue.path ?? ''}:${String(index)}`,
        severity: issue.severity,
        code: issue.code,
        message: issue.message,
        line,
        column,
      })),
    [positioned],
  );
  const errorCount = issues.filter((issue) => issue.severity === 'error').length;
  const errorsByPointer = useMemo(() => {
    const map = new Map<string, string>();
    for (const issue of issues) {
      if (issue.severity !== 'error' || issue.path === undefined) continue;
      map.set(issue.path, [map.get(issue.path), issue.message].filter(Boolean).join(' '));
    }
    return map;
  }, [issues]);

  const form = useMemo(() => readFormValues(text), [text]);
  const activeTab: TabName = tab === 'form' && !form.ok ? 'issues' : tab;

  const save = useMutation({
    mutationFn: (args: { base: number; contentYaml: string }) =>
      api.client.createSpecRevision(org.orgId, spec.id, {
        baseRevision: args.base,
        contentYaml: args.contentYaml,
      }),
    onSuccess: async (revision, args) => {
      setSaved({ revision: revision.revision, text: args.contentYaml });
      setSavedNote(`Saved as revision ${String(revision.revision)}`);
      announce(`Saved as revision ${String(revision.revision)}`);
      setConflict(null);
      await queryClient.invalidateQueries({ queryKey: qk.spec(org.orgId, spec.id) });
      await queryClient.invalidateQueries({ queryKey: qk.specs(org.orgId, spec.projectId) });
    },
    onError: (error) => {
      setSavedNote(null);
      const latest = latestFromConflict(error);
      if (latest !== null) setConflict(latest);
    },
  });
  const conflictError = latestFromConflict(save.error) !== null;
  useEffect(() => {
    if (save.error !== null && !conflictError) summaryRef.current?.focus();
  }, [save.error, conflictError]);

  let saveBlocked: string | null = null;
  if (tooLarge) saveBlocked = TOO_LARGE_MESSAGE;
  else if (errorCount > 0)
    saveBlocked = `Fix the ${String(errorCount)} ${errorCount === 1 ? 'error' : 'errors'} first.`;
  else if (!dirty) saveBlocked = 'There are no changes to save.';
  else if (checking) saveBlocked = 'Checking the spec with the server…';
  else if (save.isPending) saveBlocked = 'Saving…';

  function submit(base: number) {
    if (save.isPending || tooLarge) return;
    save.mutate({ base, contentYaml: text });
  }

  const guard = useCallback(
    (action: () => void) => {
      if (dirty) setPendingNav(() => action);
      else action();
    },
    [dirty],
  );

  function onPatch(patch: SpecFormPatch) {
    const view = viewRef.current;
    const current = view ? view.state.doc.toString() : text;
    const change = minimalChange(current, applyFormPatch(current, patch));
    if (change === null) return;
    if (view) view.dispatch({ changes: change, userEvent: 'input.form' });
    else setText(applyFormPatch(current, patch));
  }

  function onSelectIssue(issue: ListedIssue) {
    const view = viewRef.current;
    const found = positioned[listed.findIndex((item) => item.key === issue.key)];
    if (!view || !found) return;
    const offset = Math.min(found.offset, view.state.doc.length);
    view.dispatch({
      selection: EditorSelection.cursor(offset),
      effects: EditorView.scrollIntoView(offset, { y: 'center' }),
    });
    view.focus();
  }

  const createHref = `/o/${org.slug}/environments/new?projectId=${spec.projectId}&specId=${spec.id}`;
  const normalized = answer?.result?.normalized ?? lastNormalized?.normalized ?? null;
  const digest = answer?.result?.specDigest ?? lastNormalized?.specDigest ?? initial?.specDigest ?? null;
  const normalizedCurrent = answer?.result?.normalized != null;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          {initial === null ? (
            <p>No revisions yet.</p>
          ) : (
            <RevisionSelector
              revisions={revisions}
              value={initial.revision}
              onSelect={(revision) => {
                guard(() => {
                  router.push(
                    revision >= latestAtMount ? basePath : `${basePath}?revision=${String(revision)}`,
                  );
                });
              }}
            />
          )}
        </div>
        <div className="flex flex-wrap items-start gap-2">
          {roleCan(org.role, 'environments.create') ? (
            <Link
              className={buttonVariants({ variant: 'secondary' })}
              href={createHref}
              onClick={(event) => {
                if (!dirty) return;
                event.preventDefault();
                guard(() => {
                  router.push(createHref);
                });
              }}
            >
              Create environment
            </Link>
          ) : null}
          {readOnly ? null : (
            <div className="flex flex-col items-end gap-1">
              <Button
                disabled={saveBlocked !== null}
                aria-describedby="save-reason"
                onClick={() => {
                  submit(saved.revision);
                }}
              >
                {save.isPending && !conflict ? 'Saving…' : 'Save as new revision'}
              </Button>
              {saveBlocked === null ? null : (
                <span id="save-reason" className="text-sm text-text-muted">
                  {saveBlocked}
                </span>
              )}
            </div>
          )}
        </div>
      </div>

      {savedNote === null ? null : <p className="text-success">{savedNote}</p>}
      {isOld ? (
        <Banner variant="info" title={`You are viewing revision ${String(initial.revision)}`}>
          <p>
            It is read-only. The latest is revision {String(latestAtMount)}.{' '}
            <Link className="underline" href={basePath}>
              Open the latest revision
            </Link>
          </p>
        </Banner>
      ) : !canWrite ? (
        <Banner variant="info" title="Read-only">
          <p>Saving needs the specs.write permission.</p>
        </Banner>
      ) : null}
      {save.error !== null && !conflictError ? (
        <div ref={summaryRef} tabIndex={-1} aria-label="Error summary" className="outline-offset-2">
          <MutationError error={save.error} />
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <SpecEditor
          value={text}
          onChange={setText}
          markers={markers}
          viewRef={viewRef}
          readOnly={readOnly}
          editable={!isOld}
        />
        <Tabs
          value={activeTab}
          onValueChange={(next) => {
            setTab(next as TabName);
          }}
        >
          <TabsList aria-label="Spec panels">
            <TabsTrigger value="form" disabled={!form.ok} aria-describedby={form.ok ? undefined : 'form-off'}>
              Form
            </TabsTrigger>
            <TabsTrigger value="issues">Issues ({String(listed.length)})</TabsTrigger>
            <TabsTrigger value="normalized">Normalized</TabsTrigger>
          </TabsList>
          {form.ok ? null : (
            <p id="form-off" className="pt-2 text-sm text-text-muted">
              {form.message}
            </p>
          )}
          <TabsContent value="form">
            {form.ok ? (
              <SpecForm values={form.values} errors={errorsByPointer} disabled={readOnly} onPatch={onPatch} />
            ) : null}
          </TabsContent>
          <TabsContent value="issues">
            <IssueList issues={listed} onSelect={onSelectIssue} checking={checking} />
          </TabsContent>
          <TabsContent value="normalized">
            <section aria-labelledby="normalized-heading" className="flex flex-col gap-2">
              <h2 id="normalized-heading" className="text-lg font-semibold">
                Normalized spec
              </h2>
              {normalized === null ? (
                <p className="text-text-muted">
                  {checking ? 'Checking the spec…' : 'The normalized spec shows once the spec is valid.'}
                </p>
              ) : (
                <>
                  {normalizedCurrent ? null : (
                    <p className="text-sm text-text-muted">Showing the last valid version of your text.</p>
                  )}
                  <pre className="max-h-96 overflow-auto rounded-md border border-border bg-surface p-3 font-mono text-sm">
                    {JSON.stringify(normalized, null, 2)}
                  </pre>
                </>
              )}
              {digest === null ? null : (
                <p>
                  Spec digest: <code className="break-all font-mono">{digest}</code>
                </p>
              )}
            </section>
          </TabsContent>
        </Tabs>
      </div>

      {conflict === null ? null : (
        <ConflictDialog
          specId={spec.id}
          latest={conflict}
          mine={text}
          saving={save.isPending}
          error={conflictError ? null : save.error}
          onOpenLatest={() => {
            setConflict(null);
            save.reset();
            void onOpenLatest();
          }}
          onOverwrite={() => {
            submit(conflict);
          }}
          onClose={() => {
            setConflict(null);
            save.reset();
          }}
        />
      )}
      <ConfirmDialog
        open={pendingNav !== null}
        onOpenChange={(open) => {
          if (!open) setPendingNav(null);
        }}
        title="Discard unsaved changes?"
        description="Your edits to this spec have not been saved as a revision."
        confirmLabel="Discard changes"
        onConfirm={() => {
          const go = pendingNav;
          setPendingNav(null);
          go?.();
        }}
      />
    </div>
  );
}

/** Loads the revision to show. It is chosen once, when this component mounts (the page remounts it on a switch). */
function RevisionLoader({
  spec,
  param,
  onOpenLatest,
}: {
  spec: SpecDto;
  param: number | null;
  onOpenLatest: () => Promise<void>;
}) {
  const org = useOrg();
  const api = useApi();
  const [latestAtMount] = useState(spec.latestRevision);
  const [revision] = useState(param ?? spec.latestRevision);
  const revisions = useQuery({
    queryKey: qk.specRevisions(org.orgId, spec.id),
    queryFn: () => api.client.listSpecRevisions(org.orgId, spec.id, { limit: 50 }),
  });
  const loaded = useQuery({
    queryKey: qk.specRevision(org.orgId, spec.id, revision),
    queryFn: () => api.client.getSpecRevision(org.orgId, spec.id, revision),
    enabled: revision > 0,
    staleTime: Number.POSITIVE_INFINITY,
  });
  if (revision === 0) {
    return (
      <Workspace
        spec={spec}
        revisions={[]}
        initial={null}
        latestAtMount={latestAtMount}
        onOpenLatest={onOpenLatest}
      />
    );
  }
  return (
    <QueryBoundary query={loaded}>
      {(initial) => (
        <Workspace
          spec={spec}
          revisions={revisions.data?.items ?? [initial]}
          initial={initial}
          latestAtMount={latestAtMount}
          onOpenLatest={onOpenLatest}
        />
      )}
    </QueryBoundary>
  );
}

function SpecPage() {
  const org = useOrg();
  const api = useApi();
  const router = useRouter();
  const queryClient = useQueryClient();
  const params = useParams<{ projectId: string; specId: string }>();
  const search = useSearchParams();
  const [nonce, setNonce] = useState(0);
  const requested = search.get('revision');
  const param = requested !== null && /^[1-9]\d*$/.test(requested) ? Number(requested) : null;
  const canRead = roleCan(org.role, 'specs.read');
  const spec = useQuery({
    queryKey: qk.spec(org.orgId, params.specId),
    queryFn: () => api.client.getSpec(org.orgId, params.specId),
    enabled: canRead,
  });
  const openLatest = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: qk.spec(org.orgId, params.specId) });
    router.replace(`/o/${org.slug}/projects/${params.projectId}/specs/${params.specId}`);
    setNonce((n) => n + 1);
  }, [org.orgId, org.slug, params.projectId, params.specId, queryClient, router]);
  if (!canRead) return <ForbiddenState />;
  return (
    <div className="flex flex-col gap-4">
      <p>
        <Link className="underline" href={`/o/${org.slug}/projects/${params.projectId}?tab=specs`}>
          Back to the project
        </Link>
      </p>
      <QueryBoundary query={spec}>
        {(data) =>
          data.projectId === params.projectId ? (
            <>
              <h1 className="text-2xl font-semibold">
                Spec <span className="font-mono">{data.name}</span>
              </h1>
              <RevisionLoader
                key={`${param === null ? 'latest' : String(param)}:${String(nonce)}`}
                spec={data}
                param={param}
                onOpenLatest={openLatest}
              />
            </>
          ) : (
            <Banner variant="danger" title="Not found">
              <p>This spec does not belong to this project.</p>
            </Banner>
          )
        }
      </QueryBoundary>
    </div>
  );
}

/** S-09. `useSearchParams` needs a Suspense boundary in a prerendered route. */
export default function SpecEditorPage() {
  return (
    <Suspense fallback={<Skeleton className="h-96 w-full" />}>
      <SpecPage />
    </Suspense>
  );
}
