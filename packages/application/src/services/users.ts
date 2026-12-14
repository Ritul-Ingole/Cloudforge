import type { UserRow } from '@cloudforge/db';
import type { ServiceDeps } from '../deps.js';

/** Identity from GitHub sign-in. Same shape as `GitHubClient.exchangeUserCode`. */
export type GithubIdentity = {
  githubUserId: number;
  login: string;
  email: string | null;
  name: string | null;
  avatarUrl: string | null;
};

export type UserService = {
  /**
   * Finds the user by GitHub user ID or creates one, and refreshes login, name and avatar. The email
   * is set only when the user has none and no other user already holds it. Accounts are never linked
   * by email.
   */
  upsertFromGithub(identity: GithubIdentity): Promise<UserRow>;
};

const MAX_LOGIN = 39;
const MAX_NAME = 100;
const MAX_AVATAR = 500;
const MAX_EMAIL = 254;

/**
 * User lookups for sign-in.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#4-github-sign-in
 */
export function createUserService(deps: ServiceDeps): UserService {
  const users = deps.db.global.users;

  async function usableEmail(identity: GithubIdentity): Promise<string | null> {
    const email = identity.email;
    if (email === null || email === '' || email.length > MAX_EMAIL) return null;
    return (await users.findByEmailInsensitive(email)) === null ? email : null;
  }

  async function refresh(existing: UserRow, identity: GithubIdentity): Promise<UserRow> {
    const fields = {
      githubLogin: identity.login.slice(0, MAX_LOGIN),
      displayName: (identity.name?.trim() || identity.login).slice(0, MAX_NAME),
      avatarUrl:
        identity.avatarUrl !== null && identity.avatarUrl.length <= MAX_AVATAR ? identity.avatarUrl : null,
    };
    const email = existing.email === null ? await usableEmail(identity) : null;
    let updated: UserRow | null;
    try {
      updated = await users.update(existing.id, email === null ? fields : { ...fields, email });
    } catch (err) {
      // Another sign-in may have claimed the email since the check; retry without it.
      if (email === null) throw err;
      updated = await users.update(existing.id, fields);
    }
    return updated ?? existing;
  }

  return {
    async upsertFromGithub(identity) {
      const githubUserId = BigInt(identity.githubUserId);
      const existing = await users.findByGithubUserId(githubUserId);
      if (existing !== null) return refresh(existing, identity);
      try {
        return await users.create({
          githubUserId,
          githubLogin: identity.login.slice(0, MAX_LOGIN),
          displayName: (identity.name?.trim() || identity.login).slice(0, MAX_NAME),
          avatarUrl:
            identity.avatarUrl !== null && identity.avatarUrl.length <= MAX_AVATAR
              ? identity.avatarUrl
              : null,
          email: await usableEmail(identity),
          isDevUser: false,
        });
      } catch (err) {
        // A concurrent first sign-in may have created the user; use that row if it exists.
        const created = await users.findByGithubUserId(githubUserId);
        if (created === null) throw err;
        return refresh(created, identity);
      }
    },
  };
}
