import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import { systemClock, type Clock } from '@cloudforge/core';
import { SourceError } from '../sources/types.js';
import { createInstallationTokens } from './auth.js';
import { GithubError, errorForStatus, toGithubError } from './errors.js';
import { clampLimit, decodeCursor, encodeCursor, nextPageFromLink } from './pagination.js';

export type GithubRepoInfo = {
  providerRepoId: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  archived: boolean;
};
export type RefInfo = {
  type: 'branch' | 'pull_request';
  name: string;
  commitSha: string;
  pullRequestNumber: number | null;
  title: string | null;
};

/** REPO_INTELLIGENCE section 2. Fakes implement this in tests. */
export interface GitHubClient {
  appSlug(): string;
  exchangeUserCode(code: string): Promise<{
    githubUserId: number;
    login: string;
    email: string | null;
    name: string | null;
    avatarUrl: string | null;
  }>;
  getInstallation(installationId: number): Promise<{
    installationId: number;
    accountLogin: string;
    accountType: string;
    repositorySelection: 'all' | 'selected';
    permissions: Record<string, string>;
    suspendedAt: string | null;
  }>;
  listInstallationRepositories(
    installationId: number,
    page: { cursor?: string; limit: number },
  ): Promise<{ items: GithubRepoInfo[]; nextCursor: string | null }>;
  getRepository(installationId: number, providerRepoId: string): Promise<GithubRepoInfo>;
  listRefs(
    installationId: number,
    fullName: string,
    type: 'branch' | 'pull_request',
    page: { cursor?: string; limit: number },
  ): Promise<{ items: RefInfo[]; nextCursor: string | null }>;
  resolveRef(
    installationId: number,
    fullName: string,
    ref: { type: 'branch' | 'pull_request' | 'commit'; name: string },
  ): Promise<{ commitSha: string }>;
  downloadTarball(
    installationId: number,
    fullName: string,
    commitSha: string,
    destFile: string,
    maxBytes: number,
  ): Promise<{ bytes: number }>;
}

/** Minimal logger shape. Only fixed event names are logged, never tokens or headers. */
export type GithubLogger = { warn(obj: Record<string, unknown>, msg: string): void };

export type GithubClientConfig = {
  appId: string;
  slug: string;
  clientId: string;
  clientSecret: string;
  privateKeyPem: string;
  baseUrl?: string;
  oauthBaseUrl?: string;
  timeoutMs?: number;
  clock?: Clock;
  logger?: GithubLogger;
};

const DEFAULT_BASE_URL = 'https://api.github.com';
const DEFAULT_OAUTH_BASE_URL = 'https://github.com';
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const CODELOAD_HOST = 'codeload.github.com';
const FULL_NAME = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const REPO_ID = /^[0-9]{1,20}$/;
const USER_AGENT = 'cloudforge';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const quietLog = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function splitFullName(fullName: string): { owner: string; repo: string } {
  const m = FULL_NAME.exec(fullName);
  const owner = m?.[1];
  const repo = m?.[2];
  if (
    owner === undefined ||
    repo === undefined ||
    owner === '.' ||
    owner === '..' ||
    repo === '.' ||
    repo === '..'
  ) {
    throw new GithubError('NOT_FOUND');
  }
  return { owner, repo };
}

function requireCommit(sha: string): string {
  if (!COMMIT_SHA.test(sha)) throw new GithubError('NOT_FOUND');
  return sha;
}

function repoInfo(r: unknown): GithubRepoInfo {
  if (!isObject(r)) throw new GithubError('GITHUB_UNAVAILABLE');
  const id = r['id'];
  const fullName = str(r['full_name']);
  const defaultBranch = str(r['default_branch']);
  if ((typeof id !== 'number' && typeof id !== 'string') || fullName === null || defaultBranch === null) {
    throw new GithubError('GITHUB_UNAVAILABLE');
  }
  return {
    providerRepoId: String(id),
    fullName,
    private: r['private'] === true,
    defaultBranch,
    archived: r['archived'] === true,
  };
}

function sha(v: unknown): string {
  if (typeof v === 'string' && COMMIT_SHA.test(v)) return v;
  throw new GithubError('GITHUB_UNAVAILABLE');
}

/**
 * Whether a redirect target may be followed: https only, to the configured API host or
 * codeload.github.com. An http loopback target is accepted only when the configured base URL
 * is itself http on a loopback address (tests) and the host and port are the same.
 */
export function isAllowedRedirect(target: URL, base: URL): boolean {
  if (target.username !== '' || target.password !== '') return false;
  if (target.protocol === 'https:') return target.host === base.host || target.hostname === CODELOAD_HOST;
  return (
    target.protocol === 'http:' &&
    base.protocol === 'http:' &&
    LOOPBACK_HOSTS.has(base.hostname) &&
    target.host === base.host
  );
}

/**
 * GitHub App client (REPO_INTELLIGENCE section 2). Installation tokens live in memory only and
 * are refreshed five minutes before expiry by the injected clock. Failures are GithubError with
 * fixed messages. Never contacts anything except the configured base URLs.
 */
export function createGithubClient(cfg: GithubClientConfig): GitHubClient {
  const clock = cfg.clock ?? systemClock;
  const baseUrl = (cfg.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const oauthBaseUrl = (cfg.oauthBaseUrl ?? DEFAULT_OAUTH_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const base = new URL(baseUrl);

  const timedFetch = ((input: string | URL | Request, init?: RequestInit) =>
    fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })) as typeof fetch;

  const octokit = new Octokit({
    baseUrl,
    userAgent: USER_AGENT,
    log: quietLog,
    request: { fetch: timedFetch },
  });
  const appAuth = createAppAuth({
    appId: cfg.appId,
    privateKey: cfg.privateKeyPem,
    clientId: cfg.clientId,
    clientSecret: cfg.clientSecret,
    request: octokit.request,
  });
  const tokens = createInstallationTokens({
    clock,
    async mint(installationId) {
      // refresh: true bypasses the library cache, which uses the real clock; ours is the cache.
      const auth = await appAuth({ type: 'installation', installationId, refresh: true });
      return { token: auth.token, expiresAt: new Date(auth.expiresAt) };
    },
  });

  async function withToken<T>(installationId: number, fn: (authorization: string) => Promise<T>): Promise<T> {
    try {
      return await fn(`bearer ${await tokens.get(installationId)}`);
    } catch (err) {
      throw toGithubError(err);
    }
  }

  async function jsonFetch(url: string, init: RequestInit): Promise<unknown> {
    const res = await timedFetch(url, init);
    if (!res.ok) throw errorForStatus(res.status, res.headers);
    return await res.json();
  }

  function warn(event: string, err: unknown): void {
    const e = toGithubError(err);
    cfg.logger?.warn({ event, code: e.code, status: e.status }, 'github request failed');
  }

  return {
    appSlug: () => cfg.slug,

    async exchangeUserCode(code) {
      try {
        const tokenJson = await jsonFetch(`${oauthBaseUrl}/login/oauth/access_token`, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'User-Agent': USER_AGENT,
          },
          body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code }),
        });
        const accessToken = isObject(tokenJson) ? str(tokenJson['access_token']) : null;
        if (accessToken === null || accessToken === '') throw new GithubError('GITHUB_UNAVAILABLE');
        const headers = {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': USER_AGENT,
        };
        const user = await jsonFetch(`${baseUrl}/user`, { method: 'GET', headers });
        const id = isObject(user) ? user['id'] : null;
        const login = isObject(user) ? str(user['login']) : null;
        if (!isObject(user) || typeof id !== 'number' || !Number.isInteger(id) || id <= 0 || !login) {
          throw new GithubError('GITHUB_UNAVAILABLE');
        }
        // Only the primary verified address. A failure here means "no email", not a failed sign-in.
        let email: string | null = null;
        try {
          const emails = await jsonFetch(`${baseUrl}/user/emails`, { method: 'GET', headers });
          if (Array.isArray(emails)) {
            const primary = emails.find(
              (e): e is Json => isObject(e) && e['primary'] === true && e['verified'] === true,
            );
            email = primary === undefined ? null : str(primary['email']);
          }
        } catch {
          email = null;
        }
        return {
          githubUserId: id,
          login,
          email,
          name: str(user['name']),
          avatarUrl: str(user['avatar_url']),
        };
      } catch (err) {
        warn('exchange_user_code', err);
        throw toGithubError(err);
      }
    },

    async getInstallation(installationId) {
      try {
        const { token } = await appAuth({ type: 'app' });
        const { data } = await octokit.request('GET /app/installations/{installation_id}', {
          installation_id: installationId,
          headers: { authorization: `bearer ${token}` },
        });
        const account: Json = isObject(data.account) ? data.account : {};
        const accountLogin = str(account['login']) ?? str(account['slug']);
        if (accountLogin === null) throw new GithubError('GITHUB_UNAVAILABLE');
        const permissions: Record<string, string> = {};
        for (const [k, v] of Object.entries(data.permissions)) if (typeof v === 'string') permissions[k] = v;
        return {
          installationId: data.id,
          accountLogin,
          accountType: str(account['type']) ?? 'Organization',
          repositorySelection:
            data.repository_selection === 'selected' ? ('selected' as const) : ('all' as const),
          permissions,
          suspendedAt: data.suspended_at,
        };
      } catch (err) {
        warn('get_installation', err);
        throw toGithubError(err);
      }
    },

    async listInstallationRepositories(installationId, page) {
      // Inputs are validated before a token is minted or any request is made.
      const current = decodeCursor(page.cursor);
      return withToken(installationId, async (authorization) => {
        const res = await octokit.request('GET /installation/repositories', {
          per_page: clampLimit(page.limit),
          page: current,
          headers: { authorization },
        });
        const next = nextPageFromLink(res.headers.link);
        return {
          items: res.data.repositories.map(repoInfo),
          nextCursor: next === null ? null : encodeCursor(next),
        };
      });
    },

    getRepository(installationId, providerRepoId) {
      if (!REPO_ID.test(providerRepoId)) return Promise.reject(new GithubError('NOT_FOUND'));
      return withToken(installationId, async (authorization) => {
        const res = await octokit.request('GET /repositories/{repository_id}', {
          repository_id: Number(providerRepoId),
          headers: { authorization },
        });
        return repoInfo(res.data);
      });
    },

    async listRefs(installationId, fullName, type, page) {
      const { owner, repo } = splitFullName(fullName);
      const current = decodeCursor(page.cursor);
      return withToken(installationId, async (authorization) => {
        const common = {
          owner,
          repo,
          per_page: clampLimit(page.limit),
          page: current,
          headers: { authorization },
        };
        if (type === 'branch') {
          const res = await octokit.request('GET /repos/{owner}/{repo}/branches', common);
          return {
            items: res.data.map((b): RefInfo => ({
              type: 'branch',
              name: b.name,
              commitSha: sha(b.commit.sha),
              pullRequestNumber: null,
              title: null,
            })),
            nextCursor: nextCursor(res.headers.link),
          };
        }
        const res = await octokit.request('GET /repos/{owner}/{repo}/pulls', { ...common, state: 'open' });
        return {
          items: res.data.map((p): RefInfo => ({
            type: 'pull_request',
            name: String(p.number),
            commitSha: sha(p.head.sha),
            pullRequestNumber: p.number,
            title: p.title,
          })),
          nextCursor: nextCursor(res.headers.link),
        };
      });
    },

    async resolveRef(installationId, fullName, ref) {
      const { owner, repo } = splitFullName(fullName);
      if (ref.type === 'commit') requireCommit(ref.name);
      if (ref.type === 'pull_request' && !/^[0-9]{1,9}$/.test(ref.name)) throw new GithubError('NOT_FOUND');
      if (ref.type === 'branch' && (ref.name === '' || ref.name.length > 255 || ref.name.includes('\0'))) {
        throw new GithubError('NOT_FOUND');
      }
      return withToken(installationId, async (authorization) => {
        const headers = { authorization };
        if (ref.type === 'commit') {
          const res = await octokit.request('GET /repos/{owner}/{repo}/commits/{ref}', {
            owner,
            repo,
            ref: ref.name,
            headers,
          });
          return { commitSha: sha(res.data.sha) };
        }
        if (ref.type === 'pull_request') {
          const res = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
            owner,
            repo,
            pull_number: Number(ref.name),
            headers,
          });
          return { commitSha: sha(res.data.head.sha) };
        }
        if (ref.name === '' || ref.name.length > 255 || ref.name.includes('\0'))
          throw new GithubError('NOT_FOUND');
        const res = await octokit.request('GET /repos/{owner}/{repo}/branches/{branch}', {
          owner,
          repo,
          branch: ref.name,
          headers,
        });
        return { commitSha: sha(res.data.commit.sha) };
      });
    },

    async downloadTarball(installationId, fullName, commitSha, destFile, maxBytes) {
      let failure: unknown;
      try {
        const { owner, repo } = splitFullName(fullName);
        const target = `${baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tarball/${requireCommit(commitSha)}`;
        const authorization = `bearer ${await tokens.get(installationId)}`;
        return await download(new URL(target), authorization, destFile, maxBytes);
      } catch (err) {
        failure = err;
      }
      // EEXIST means the file was there before us (opened with 'wx'): never delete someone else's file.
      if ((failure as { code?: unknown } | null)?.code !== 'EEXIST') await rm(destFile, { force: true });
      if (failure instanceof SourceError) throw failure;
      warn('download_tarball', failure);
      throw toGithubError(failure);
    },
  };

  function nextCursor(link: string | undefined): string | null {
    const next = nextPageFromLink(link);
    return next === null ? null : encodeCursor(next);
  }

  /** Follows at most three allowed redirects without Authorization and streams the body to disk. */
  async function download(start: URL, authorization: string, destFile: string, maxBytes: number) {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    // Idle timeout: re-armed on every chunk, so a slow but steady download is not cut off.
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        controller.abort();
      }, timeoutMs);
    };
    try {
      arm();
      let url = start;
      let first = true;
      for (let hops = 0; ; hops += 1) {
        const headers: Record<string, string> = {
          Accept: 'application/vnd.github+json',
          'User-Agent': USER_AGENT,
        };
        if (first) headers['Authorization'] = authorization;
        const res = await fetch(url, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: controller.signal,
        });
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location');
          await res.body?.cancel();
          if (hops >= MAX_REDIRECTS || location === null)
            throw new GithubError('GITHUB_UNAVAILABLE', res.status);
          let next: URL;
          try {
            next = new URL(location, url);
          } catch {
            throw new GithubError('GITHUB_UNAVAILABLE', res.status);
          }
          if (!isAllowedRedirect(next, base)) throw new GithubError('GITHUB_UNAVAILABLE', res.status);
          url = next;
          first = false;
          continue;
        }
        if (!res.ok || res.body === null) {
          await res.body?.cancel();
          throw errorForStatus(res.status, res.headers);
        }
        const declared = Number(res.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > maxBytes) {
          await res.body.cancel();
          throw new SourceError('REPO_TOO_LARGE', 'Archive is too large');
        }
        let bytes = 0;
        const counter = new Transform({
          transform(chunk: Buffer, _enc, done) {
            bytes += chunk.length;
            if (bytes > maxBytes) {
              done(new SourceError('REPO_TOO_LARGE', 'Archive is too large'));
              return;
            }
            arm();
            done(null, chunk);
          },
        });
        await pipeline(
          Readable.fromWeb(res.body),
          counter,
          createWriteStream(destFile, { flags: 'wx', mode: 0o600 }),
        );
        return { bytes };
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
