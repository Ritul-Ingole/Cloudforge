'use client';

import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef } from 'react';
import { useApi } from '../../lib/api';
import { useOrg } from '../../lib/org-context';
import { Input } from '../ui/input';
import { Select } from '../ui/select';

export type RefValue = { type: 'branch' | 'pull_request' | 'commit'; name: string };

const KINDS = [
  { value: 'branch', label: 'Branch' },
  { value: 'pull_request', label: 'Pull request' },
  { value: 'commit', label: 'Commit' },
] as const;

export const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** True when the value can be sent: a chosen branch or pull request, or a full 40-character commit. */
export function isRefComplete(value: RefValue | null): value is RefValue {
  if (value === null || value.name === '') return false;
  return value.type === 'commit' ? COMMIT_SHA.test(value.name) : true;
}

/**
 * Picks the ref of a new environment: a branch or pull request from the repository (`listRefs`), or a commit
 * typed as 40 hex characters. A pull request is sent as its number (API section 8). The fixture repository
 * has the single branch "main".
 */
export function RefPicker({
  repositoryId,
  value,
  onChange,
  disabled = false,
  error,
}: {
  repositoryId: string | null;
  value: RefValue | null;
  onChange: (value: RefValue | null) => void;
  disabled?: boolean;
  error?: string | undefined;
}) {
  const org = useOrg();
  const api = useApi();
  const id = useId();
  const kind = value?.type ?? 'branch';
  const listed = kind === 'commit' ? null : kind;
  const refs = useQuery({
    queryKey: ['org', org.orgId, 'repository', repositoryId, 'refs', listed],
    queryFn: () => api.client.listRefs(org.orgId, repositoryId ?? '', listed ?? 'branch', { limit: 100 }),
    enabled: repositoryId !== null && listed !== null,
  });
  // Start on the first branch (the fixture repository has only "main"); a later "Choose…" is respected.
  const preselected = useRef(false);
  const firstBranch = kind === 'branch' ? refs.data?.items[0]?.name : undefined;
  useEffect(() => {
    if (preselected.current || value !== null || firstBranch === undefined) return;
    preselected.current = true;
    onChange({ type: 'branch', name: firstBranch });
  }, [firstBranch, value, onChange]);
  const errorId = `${id}-error`;
  return (
    <fieldset className="flex flex-col gap-2" disabled={disabled}>
      <legend className="font-medium">Ref</legend>
      <div role="radiogroup" aria-label="Kind of ref" className="flex flex-wrap gap-4">
        {KINDS.map((k) => (
          <label key={k.value} className="flex items-center gap-1">
            <input
              type="radio"
              name={`${id}-kind`}
              checked={kind === k.value}
              onChange={() => {
                onChange({ type: k.value, name: '' });
              }}
            />
            {k.label}
          </label>
        ))}
      </div>
      {kind === 'commit' ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-sha`}>Commit SHA (40 characters)</label>
          <Input
            id={`${id}-sha`}
            className="font-mono"
            value={value?.name ?? ''}
            autoComplete="off"
            aria-invalid={error !== undefined}
            aria-describedby={error === undefined ? undefined : errorId}
            onChange={(event) => {
              onChange({ type: 'commit', name: event.target.value.trim().toLowerCase() });
            }}
          />
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-ref`}>
            {kind === 'branch' ? 'Choose a branch' : 'Choose a pull request'}
          </label>
          <Select
            id={`${id}-ref`}
            value={value?.name ?? ''}
            disabled={repositoryId === null || refs.isPending}
            aria-invalid={error !== undefined}
            aria-describedby={error === undefined ? undefined : errorId}
            onChange={(event) => {
              onChange(event.target.value === '' ? null : { type: kind, name: event.target.value });
            }}
          >
            <option value="">{refs.isPending && repositoryId !== null ? 'Loading…' : 'Choose…'}</option>
            {(refs.data?.items ?? []).map((ref) => {
              const name = kind === 'pull_request' ? String(ref.pullRequestNumber ?? ref.name) : ref.name;
              return (
                <option key={`${ref.type}-${name}`} value={name}>
                  {kind === 'pull_request'
                    ? `#${name}${ref.title === null ? '' : ` ${ref.title}`}`
                    : ref.name}
                </option>
              );
            })}
          </Select>
          {refs.isError ? (
            <p className="text-sm text-danger">The refs could not be loaded. Try again, or enter a commit.</p>
          ) : refs.data !== undefined && refs.data.items.length === 0 ? (
            <p className="text-sm text-text-muted">
              This repository has no {kind === 'branch' ? 'branches' : 'open pull requests'}.
            </p>
          ) : null}
        </div>
      )}
      {error === undefined ? null : (
        <p id={errorId} className="text-sm text-danger">
          {error}
        </p>
      )}
    </fieldset>
  );
}
