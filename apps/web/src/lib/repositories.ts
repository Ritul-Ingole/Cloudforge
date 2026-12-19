import type { ApiClient } from '@cloudforge/api-client';
import type { RepositoryDto } from '@cloudforge/contracts';

const PAGE = 100;
const MAX_PAGES = 5;

/**
 * Every repository of the organization, including disconnected ones (a project may still point at one). Reads at
 * most 500; an organization with more shows "Unknown repository" for the rest.
 */
export async function fetchAllRepositories(client: ApiClient, orgId: string): Promise<RepositoryDto[]> {
  const all: RepositoryDto[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < MAX_PAGES; i += 1) {
    const page = await client.listRepositories(orgId, { limit: PAGE, cursor, includeDisconnected: true });
    all.push(...page.items);
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  return all;
}
