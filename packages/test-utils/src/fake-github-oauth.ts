import { AppError } from '@cloudforge/core';

// Same shapes as apps/api GithubOAuthPort; declared here because test-utils may not depend on apps.
type FakeIdentity = {
  githubUserId: number;
  login: string;
  email: string | null;
  name: string | null;
  avatarUrl: string | null;
};

type FakeGithubOAuth = {
  authorizeUrl(params: { state: string; redirectUri: string }): string;
  exchangeUserCode(code: string): Promise<FakeIdentity>;
};

/**
 * A GitHub OAuth port that never touches the network. `users` maps an authorization code to the
 * identity it returns; an unknown code fails with `GITHUB_UNAVAILABLE`, like a GitHub error response.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#4-github-sign-in
 */
export function createFakeGithubOAuth(users: Record<string, FakeIdentity>): FakeGithubOAuth {
  return {
    authorizeUrl({ state, redirectUri }) {
      const url = new URL('https://github.test/login/oauth/authorize');
      url.searchParams.set('client_id', 'fake-client-id');
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('state', state);
      return url.toString();
    },
    exchangeUserCode(code) {
      const identity = Object.hasOwn(users, code) ? users[code] : undefined;
      if (identity === undefined) {
        return Promise.reject(new AppError('GITHUB_UNAVAILABLE', 'GitHub is unavailable.'));
      }
      return Promise.resolve({ ...identity });
    },
  };
}
