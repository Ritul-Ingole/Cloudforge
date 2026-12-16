import { createHmac } from 'node:crypto';

// Synthetic GitHub webhook payloads. They carry only the fields CloudForge reads plus a few
// extra ones, because real payloads have many more fields that handlers must tolerate.

export const ZERO_SHA = '0'.repeat(40);

type Repo = { id: number; fullName: string };

const repoJson = (r: Repo) => ({
  id: r.id,
  full_name: r.fullName,
  name: r.fullName.split('/')[1],
  private: true,
  node_id: 'R_synthetic',
});

/** `sha256=<hex>` over the exact bytes sent. */
export function signGithubBody(secret: string, raw: Buffer | string): string {
  return `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
}

export function installationPayload(
  action: 'created' | 'deleted' | 'suspend' | 'unsuspend',
  o: { installationId: number; accountLogin?: string },
): Record<string, unknown> {
  return {
    action,
    installation: {
      id: o.installationId,
      account: { login: o.accountLogin ?? 'octo-org', type: 'Organization', id: 99 },
      repository_selection: 'selected',
      permissions: { contents: 'read', metadata: 'read' },
      suspended_at: action === 'suspend' ? '2027-02-01T00:00:00Z' : null,
    },
    sender: { login: 'octocat', id: 1 },
  };
}

export function installationRepositoriesPayload(
  action: 'added' | 'removed',
  o: { installationId: number; repositories: Repo[] },
): Record<string, unknown> {
  const list = o.repositories.map((r) => ({
    id: r.id,
    full_name: r.fullName,
    name: r.fullName.split('/')[1],
    private: true,
  }));
  return {
    action,
    installation: { id: o.installationId, account: { login: 'octo-org', type: 'Organization' } },
    repository_selection: 'selected',
    repositories_added: action === 'added' ? list : [],
    repositories_removed: action === 'removed' ? list : [],
    sender: { login: 'octocat', id: 1 },
  };
}

export function pullRequestPayload(
  action: 'opened' | 'reopened' | 'synchronize' | 'closed' | 'labeled' | 'edited',
  o: { installationId: number; repository: Repo; number: number; headSha: string; headRef?: string },
): Record<string, unknown> {
  return {
    action,
    number: o.number,
    pull_request: {
      number: o.number,
      state: action === 'closed' ? 'closed' : 'open',
      title: 'Synthetic pull request',
      merged: false,
      head: { sha: o.headSha, ref: o.headRef ?? 'feature', repo: repoJson(o.repository) },
      base: { ref: 'main', repo: repoJson(o.repository) },
    },
    repository: repoJson(o.repository),
    installation: { id: o.installationId },
    sender: { login: 'octocat', id: 1 },
  };
}

export function pushPayload(o: {
  installationId: number;
  repository: Repo;
  ref: string;
  before?: string;
  after: string;
  deleted?: boolean;
}): Record<string, unknown> {
  return {
    ref: o.ref,
    before: o.before ?? 'f'.repeat(40),
    after: o.after,
    created: false,
    deleted: o.deleted ?? o.after === ZERO_SHA,
    forced: false,
    commits: [],
    repository: repoJson(o.repository),
    installation: { id: o.installationId },
    pusher: { name: 'octocat' },
    sender: { login: 'octocat', id: 1 },
  };
}
