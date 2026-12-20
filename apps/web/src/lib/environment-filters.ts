import { ENVIRONMENT_STATUSES } from '@cloudforge/contracts';
import type { EnvironmentStatus } from '@cloudforge/contracts';

/** The S-11 filters. They live in the URL query, so a filtered list can be shared and survives a reload. */
export type EnvironmentFilters = {
  status: EnvironmentStatus[];
  projectId: string | null;
  targetId: string | null;
  q: string;
  includeDeleted: boolean;
};

export const NO_FILTERS: EnvironmentFilters = {
  status: [],
  projectId: null,
  targetId: null,
  q: '',
  includeDeleted: false,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SEARCH = 32;

/** Reads the filters from a query string. Unknown statuses, malformed ids and over-long text are dropped. */
export function parseFilters(params: URLSearchParams): EnvironmentFilters {
  const known = new Set<string>(ENVIRONMENT_STATUSES);
  const status = [...new Set(params.getAll('status').filter((s) => known.has(s)))]
    .sort()
    .map((s) => s as EnvironmentStatus);
  const id = (name: string) => {
    const value = params.get(name);
    return value !== null && UUID.test(value) ? value : null;
  };
  return {
    status,
    projectId: id('projectId'),
    targetId: id('targetId'),
    q: (params.get('q') ?? '').trim().slice(0, MAX_SEARCH),
    includeDeleted: params.get('includeDeleted') === 'true',
  };
}

/** The query string for the filters ("" when none is set). Order is fixed, so equal filters give equal URLs. */
export function serializeFilters(filters: EnvironmentFilters): string {
  const params = new URLSearchParams();
  for (const status of [...filters.status].sort()) params.append('status', status);
  if (filters.projectId !== null) params.set('projectId', filters.projectId);
  if (filters.targetId !== null) params.set('targetId', filters.targetId);
  const q = filters.q.trim().slice(0, MAX_SEARCH);
  if (q !== '') params.set('q', q);
  if (filters.includeDeleted) params.set('includeDeleted', 'true');
  const text = params.toString();
  return text === '' ? '' : `?${text}`;
}

/** The `listEnvironments` query for the filters. Empty filters are left out. */
export function toListQuery(filters: EnvironmentFilters): {
  status?: EnvironmentStatus[];
  projectId?: string;
  targetId?: string;
  q?: string;
  includeDeleted?: boolean;
} {
  return {
    ...(filters.status.length > 0 ? { status: filters.status } : {}),
    ...(filters.projectId === null ? {} : { projectId: filters.projectId }),
    ...(filters.targetId === null ? {} : { targetId: filters.targetId }),
    ...(filters.q === '' ? {} : { q: filters.q }),
    ...(filters.includeDeleted ? { includeDeleted: true } : {}),
  };
}
