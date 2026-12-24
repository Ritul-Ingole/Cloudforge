import type { AiProposalDto, Issue } from '@cloudforge/contracts';
import { CheckCircle2, OctagonAlert, TriangleAlert } from 'lucide-react';
import { Badge } from '../ui/badge';
import { Timestamp } from '../ui/timestamp';
import { EvidenceChip } from './EvidenceChip';
import { PolicyResultList } from './PolicyResultList';

const STATUS = {
  valid: { label: 'Valid', variant: 'success', Icon: CheckCircle2 },
  partial: { label: 'Partial', variant: 'warning', Icon: TriangleAlert },
  invalid: { label: 'Invalid', variant: 'danger', Icon: OctagonAlert },
} as const;

const SEVERITY_LABEL = { error: 'Error', warning: 'Warning' } as const;

/** A read-only list of issues. A proposal has no editor to jump to, so the S-09 issue list is not reused. */
function IssuePlainList({ title, issues }: { title: string; issues: Issue[] }) {
  if (issues.length === 0) return null;
  return (
    <section aria-label={title} className="flex flex-col gap-1">
      <h3 className="font-semibold">{title}</h3>
      <ul className="flex list-disc flex-col gap-1 pl-5">
        {issues.map((issue, index) => (
          <li key={`${issue.code}-${String(index)}`}>
            <span className="font-semibold">{SEVERITY_LABEL[issue.severity]}</span>
            {issue.path === undefined ? null : <code className="ml-2 font-mono text-sm">{issue.path}</code>}
            <code className="ml-2 font-mono text-sm">{issue.code}</code>
            <span className="ml-2">{issue.message}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * The result of the AI Architect (S-10). Everything the model wrote is shown as text: React escapes it, and there is no
 * Markdown, no HTML and no automatic link. `evidenceHref` returns the link of an evidence ID, or null when the chip
 * is plain text (no analysis in the address, or the ID is "user").
 */
export function ProposalView({
  proposal,
  evidenceHref,
}: {
  proposal: AiProposalDto;
  evidenceHref: (id: string) => string | null;
}) {
  const status = STATUS[proposal.status];
  const { proposal: draft, validation } = proposal;
  const citesAnalysis = draft.assumptions.some((a) => a.evidence.some((id) => id !== 'user'));
  const linked = draft.assumptions.some((a) => a.evidence.some((id) => evidenceHref(id) !== null));
  return (
    <section aria-labelledby="proposal-heading" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="proposal-heading" className="text-lg font-semibold">
          Proposal
        </h2>
        <Badge variant={status.variant}>
          <status.Icon aria-hidden="true" className="size-3" />
          {status.label}
        </Badge>
        <span className="text-sm text-text-muted">Confidence: {draft.confidence}</span>
        <span className="text-sm text-text-muted">
          {proposal.provider}
          {proposal.modelId === null ? '' : ` · ${proposal.modelId}`} · {proposal.promptTemplateVersion}
        </span>
        <span className="text-sm text-text-muted">
          Expires <Timestamp value={proposal.expiresAt} />
        </span>
      </div>
      <p>{draft.summary}</p>

      <section aria-labelledby="proposal-yaml-heading" className="flex flex-col gap-1">
        <h3 id="proposal-yaml-heading" className="font-semibold">
          Spec preview
        </h3>
        {proposal.specYaml === null ? (
          <p className="text-text-muted">No spec was produced. Read the questions and issues below.</p>
        ) : (
          <pre
            role="region"
            aria-label="Proposed spec YAML"
            tabIndex={0}
            className="max-h-96 overflow-auto rounded-md border border-border bg-surface-2 p-3 font-mono text-sm"
          >
            {proposal.specYaml}
          </pre>
        )}
      </section>

      <section aria-labelledby="proposal-assumptions-heading" className="flex flex-col gap-1">
        <h3 id="proposal-assumptions-heading" className="font-semibold">
          Assumptions
        </h3>
        {draft.assumptions.length === 0 ? (
          <p className="text-text-muted">No assumptions were listed.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {draft.assumptions.map((assumption, index) => (
              <li key={`${String(index)}-${assumption.text}`} className="flex flex-wrap items-center gap-2">
                <span>{assumption.text}</span>
                {assumption.evidence.map((id) => (
                  <EvidenceChip key={id} id={id} href={evidenceHref(id)} />
                ))}
              </li>
            ))}
          </ul>
        )}
        {citesAnalysis && !linked ? (
          <p className="text-sm text-text-muted">
            Evidence links need the analysis this proposal used, and it is not in the address.
          </p>
        ) : null}
      </section>

      {draft.questions.length === 0 ? null : (
        <section aria-labelledby="proposal-questions-heading" className="flex flex-col gap-1">
          <h3 id="proposal-questions-heading" className="font-semibold">
            Questions
          </h3>
          <ul className="list-disc pl-5">
            {draft.questions.map((question, index) => (
              <li key={`${String(index)}-${question}`}>{question}</li>
            ))}
          </ul>
        </section>
      )}

      {draft.unsupportedRequests.length === 0 ? null : (
        <section aria-labelledby="proposal-unsupported-heading" className="flex flex-col gap-1">
          <h3 id="proposal-unsupported-heading" className="font-semibold">
            Unsupported requests
          </h3>
          <ul className="list-disc pl-5">
            {draft.unsupportedRequests.map((item, index) => (
              <li key={`${String(index)}-${item.request}`}>
                <span className="font-semibold">{item.request}</span>: {item.reason}
              </li>
            ))}
          </ul>
        </section>
      )}

      <IssuePlainList title="Spec issues" issues={validation.issues} />
      <IssuePlainList title="Compile issues" issues={validation.compileIssues} />

      <section aria-labelledby="proposal-policy-heading" className="flex flex-col gap-1">
        <h3 id="proposal-policy-heading" className="font-semibold">
          Policy results
        </h3>
        <PolicyResultList
          results={validation.policy.map((p) => ({
            ruleId: p.ruleId,
            severity: p.severity,
            outcome: p.outcome,
            message: p.message,
            path: p.path ?? null,
          }))}
        />
      </section>
    </section>
  );
}
