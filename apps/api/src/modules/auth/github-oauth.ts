import { AppError } from '@cloudforge/core';
import { z } from 'zod';

/** Identity returned by GitHub's user authorization. Same shape as `GitHubClient.exchangeUserCode`. */
export type GithubIdentity = {
  githubUserId: number;
  login: string;
  email: string | null;
  name: string | null;
  avatarUrl: string | null;
};

export type GithubOAuthPort = {
  authorizeUrl(params: { state: string; redirectUri: string }): string;
  exchangeUserCode(code: string): Promise<GithubIdentity>;
};

// The only URLs the real port ever calls. No user-controlled value becomes a URL.
const AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const USER_URL = 'https://api.github.com/user';
const EMAILS_URL = 'https://api.github.com/user/emails';
const DEFAULT_TIMEOUT_MS = 10_000;

const TokenResponseSchema = z.object({ access_token: z.string().min(1) });
const UserSchema = z.object({
  id: z.number().int().positive(),
  login: z.string().min(1),
  name: z.string().nullish(),
  avatar_url: z.string().nullish(),
});
const EmailsSchema = z.array(z.object({ email: z.string(), primary: z.boolean(), verified: z.boolean() }));

function unavailable(): AppError {
  // No cause is attached: error objects must never carry the code, secret or access token.
  return new AppError('GITHUB_UNAVAILABLE', 'GitHub is unavailable.');
}

/**
 * The real GitHub OAuth port: exchanges the code for a user access token, reads the profile and the
 * primary verified email, and discards the token. Every failure is `GITHUB_UNAVAILABLE`. Exercised
 * live only in CF-088.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#4-github-sign-in
 */
export function createGithubOAuth(cfg: {
  clientId: string;
  clientSecret: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): GithubOAuthPort {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function getJson(url: string, init: RequestInit): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    try {
      const res = await fetchImpl(url, { ...init, redirect: 'error', signal: controller.signal });
      if (!res.ok) throw unavailable();
      return await res.json();
    } catch {
      throw unavailable();
    } finally {
      clearTimeout(timer);
    }
  }

  const apiHeaders = (token: string) => ({
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'User-Agent': 'cloudforge',
  });

  return {
    authorizeUrl({ state, redirectUri }) {
      const url = new URL(AUTHORIZE_URL);
      url.searchParams.set('client_id', cfg.clientId);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('state', state);
      return url.toString();
    },

    async exchangeUserCode(code) {
      const tokenJson = await getJson(TOKEN_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'cloudforge',
        },
        body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code }),
      });
      const token = TokenResponseSchema.safeParse(tokenJson);
      if (!token.success) throw unavailable();
      const accessToken = token.data.access_token;

      const user = UserSchema.safeParse(
        await getJson(USER_URL, { method: 'GET', headers: apiHeaders(accessToken) }),
      );
      if (!user.success) throw unavailable();

      // Only the primary verified address is used. A failure here means "no email", not a failed login.
      let email: string | null = null;
      try {
        const emails = EmailsSchema.safeParse(
          await getJson(EMAILS_URL, { method: 'GET', headers: apiHeaders(accessToken) }),
        );
        if (emails.success) email = emails.data.find((e) => e.primary && e.verified)?.email ?? null;
      } catch {
        email = null;
      }

      return {
        githubUserId: user.data.id,
        login: user.data.login,
        email,
        name: user.data.name ?? null,
        avatarUrl: user.data.avatar_url ?? null,
      };
    },
  };
}
