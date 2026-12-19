'use client';

import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { AnalysisBody } from '../../../../../../../components/domain/AnalysisBody';
import { EvidenceList } from '../../../../../../../components/domain/FindingList';
import { StatusBadge } from '../../../../../../../components/domain/StatusBadge';
import { ForbiddenState, QueryBoundary } from '../../../../../../../components/settings/SectionState';
import { CopyButton } from '../../../../../../../components/ui/copy-button';
import { KeyValueList } from '../../../../../../../components/ui/KeyValueList';
import { Timestamp } from '../../../../../../../components/ui/timestamp';
import { useApi } from '../../../../../../../lib/api';
import { roleCan, useOrg } from '../../../../../../../lib/org-context';
import { qk } from '../../../../../../../lib/query-keys';

/** S-08. A read-only view of one analysis, however old. */
export default function AnalysisDetailPage() {
  const org = useOrg();
  const api = useApi();
  const params = useParams<{ projectId: string; analysisId: string }>();
  const canRead = roleCan(org.role, 'projects.read');
  const analysis = useQuery({
    queryKey: qk.analysis(org.orgId, params.analysisId),
    queryFn: () => api.client.getAnalysis(org.orgId, params.analysisId),
    enabled: canRead,
  });
  if (!canRead) return <ForbiddenState />;
  return (
    <div className="flex flex-col gap-4">
      <p>
        <Link className="underline" href={`/o/${org.slug}/projects/${params.projectId}?tab=analysis`}>
          Back to the project
        </Link>
      </p>
      <h1 className="text-2xl font-semibold">Analysis</h1>
      <QueryBoundary query={analysis}>
        {(data) => (
          <div className="flex flex-col gap-6">
            <KeyValueList
              items={[
                { label: 'Status', value: <StatusBadge kind="analysis" status={data.status} /> },
                {
                  label: 'Commit',
                  value: (
                    <span className="flex items-center gap-1">
                      <code className="font-mono">{data.commitSha}</code>
                      <CopyButton value={data.commitSha} label="Copy commit SHA" />
                    </span>
                  ),
                },
                { label: 'Layout', value: data.result?.layout ?? 'Not available' },
                { label: 'Analyzer', value: data.analyzerVersion },
                { label: 'Started', value: <Timestamp value={data.createdAt} /> },
                {
                  label: 'Completed',
                  value: data.completedAt === null ? 'Not completed' : <Timestamp value={data.completedAt} />,
                },
              ]}
            />
            <AnalysisBody analysis={data} slug={org.slug} />
            {data.result === null ? null : (
              <section aria-labelledby="evidence-heading" className="flex flex-col gap-2">
                <h2 id="evidence-heading" className="text-lg font-semibold">
                  Evidence
                </h2>
                <EvidenceList evidence={data.result.evidence} />
              </section>
            )}
          </div>
        )}
      </QueryBoundary>
    </div>
  );
}
