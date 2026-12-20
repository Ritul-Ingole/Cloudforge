'use client';

import { CheckCircle2, OctagonAlert, TriangleAlert } from 'lucide-react';
import type { PolicyRow } from '../../lib/plan-document';

function Row({ row }: { row: PolicyRow }) {
  const Icon = row.outcome === 'deny' ? OctagonAlert : row.outcome === 'warn' ? TriangleAlert : CheckCircle2;
  const label = row.outcome === 'deny' ? 'Denied' : row.outcome === 'warn' ? 'Warning' : 'Passed';
  const tone =
    row.outcome === 'deny' ? 'text-danger' : row.outcome === 'warn' ? 'text-warning' : 'text-success';
  return (
    <li className="flex items-start gap-2">
      <Icon aria-hidden="true" className={`mt-1 size-4 shrink-0 ${tone}`} />
      <span>
        <span className={`font-semibold ${tone}`}>{label}</span>{' '}
        <code className="font-mono text-sm">{row.ruleId}</code> {row.message}
        {row.path === null ? null : <span className="text-text-muted"> ({row.path})</span>}
      </span>
    </li>
  );
}

/** Policy results: denials first, then warnings, then the passed rules collapsed (PolicyResultList in FRONTEND.md section 5). */
export function PolicyResultList({ results }: { results: PolicyRow[] }) {
  if (results.length === 0) return <p className="text-text-muted">No policy results are available.</p>;
  const byRule = (a: PolicyRow, b: PolicyRow) => (a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0);
  const denied = results.filter((r) => r.outcome === 'deny').sort(byRule);
  const warned = results.filter((r) => r.outcome === 'warn').sort(byRule);
  const passed = results.filter((r) => r.outcome === 'pass').sort(byRule);
  return (
    <div className="flex flex-col gap-3">
      {denied.length + warned.length === 0 ? (
        <p>No rule denied or warned about this plan.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {[...denied, ...warned].map((row) => (
            <Row key={`${row.ruleId}-${row.path ?? ''}-${row.outcome}`} row={row} />
          ))}
        </ul>
      )}
      {passed.length === 0 ? null : (
        <details>
          <summary className="cursor-pointer font-medium">Passed rules ({String(passed.length)})</summary>
          <ul className="mt-2 flex flex-col gap-2">
            {passed.map((row) => (
              <Row key={row.ruleId} row={row} />
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
