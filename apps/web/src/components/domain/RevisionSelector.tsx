'use client';

import type { SpecRevisionDto } from '@cloudforge/contracts';
import { Select } from '../ui/select';
import { relativeTime } from '../ui/timestamp';

const SOURCE = { manual: 'manual', analysis: 'analysis', ai_proposal: 'AI proposal' } as const;

/** "Revision 3 · by carol · 2 hours ago · source: analysis" */
export function revisionLabel(revision: SpecRevisionDto, now: Date = new Date()): string {
  return [
    `Revision ${String(revision.revision)}`,
    `by ${revision.createdBy.displayName}`,
    relativeTime(new Date(revision.createdAt), now),
    `source: ${SOURCE[revision.source]}`,
  ].join(' · ');
}

/** Native select of the revisions, newest first. Choosing one is up to the page (it may ask first). */
export function RevisionSelector({
  revisions,
  value,
  onSelect,
}: {
  revisions: SpecRevisionDto[];
  value: number;
  onSelect: (revision: number) => void;
}) {
  return (
    <div className="flex items-center gap-2">
      <label htmlFor="revision-select" className="font-medium">
        Revision
      </label>
      <Select
        id="revision-select"
        className="w-auto min-w-72"
        value={String(value)}
        onChange={(event) => {
          onSelect(Number(event.target.value));
        }}
      >
        {revisions.map((revision) => (
          <option key={revision.id} value={String(revision.revision)}>
            {revisionLabel(revision)}
          </option>
        ))}
        {revisions.some((revision) => revision.revision === value) ? null : (
          <option value={String(value)}>Revision {String(value)}</option>
        )}
      </Select>
    </div>
  );
}
