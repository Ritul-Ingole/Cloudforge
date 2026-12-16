import { timingSafeEqual } from 'node:crypto';
import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { AppError, hmacSha256Base64Url, randomToken } from '@cloudforge/core';
import { appendAudit } from '@cloudforge/db';
import type { GithubInstallationRow } from '@cloudforge/db';
import { z } from 'zod';
import type { ServiceDeps } from '../deps.js';
import { assertCan, can } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import type { CandidateRepo, Page, RepoProviderPort } from '../ports/repo-provider.js';

const STATE_TTL_SECONDS = 600;

/** Payload of the install state. `kind` keeps it apart from the sign-in state of CF-019. */
const InstallStateSchema = z.strictObject({
  kind: z.literal('github-install'),
  orgId: z.uuid(),
  userId: z.uuid(),
  nonce: z.string().min(1),
  exp: z.number().int(),
});
type InstallState = z.infer<typeof InstallStateSchema>;

export type InstallErrorCode = 'forbidden' | 'conflict' | 'github_unavailable' | 'github_not_configured';

/** Where the setup callback sends the browser. Only fixed values and a slug read from the database. */
export type InstallOutcome =
  | { kind: 'sign_in' }
  | { kind: 'linked'; orgSlug: string }
  | { kind: 'error'; orgSlug: string; code: InstallErrorCode };

export type GithubInstallationService = {
  /** Signed link to GitHub's install page. Needs `github.manage` and a user (the state binds one). */
  createInstallLink(orgId: string, subject: AuthzSubject): Promise<{ installUrl: string }>;
  /** Completes the install from the callback. Never throws for caller mistakes; see {@link InstallOutcome}. */
  complete(input: {
    state: string | undefined;
    installationId: string | undefined;
    setupAction: string | undefined;
    sessionUserId: string | null;
  }): Promise<InstallOutcome>;
  list(orgId: string, subject: AuthzSubject): Promise<GithubInstallationRow[]>;
  listCandidates(
    orgId: string,
    subject: AuthzSubject,
    installationRecordId: string,
    page: Page,
  ): Promise<{ items: (CandidateRepo & { alreadyConnected: boolean })[]; nextCursor: string | null }>;
};

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

function notConfigured(): AppError {
  return new AppError('GITHUB_NOT_CONFIGURED', 'GitHub is not configured.');
}

/**
 * GitHub App installation use cases (REPO_INTELLIGENCE section 2). The install state is
 * `base64url(JSON) + "." + HMAC-SHA256(secret, base64url(JSON))` and expires after 10 minutes.
 *
 * @see docs/specs/REPO_INTELLIGENCE.md#2-github-app
 */
export function createGithubInstallationService(
  deps: ServiceDeps & { provider: RepoProviderPort; stateSecret: Buffer; appSlug: string | null },
): GithubInstallationService {
  const { db, clock, provider, stateSecret, appSlug } = deps;

  function sign(payload: InstallState): string {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${hmacSha256Base64Url(stateSecret, body)}`;
  }

  function verify(state: string | undefined): InstallState | null {
    if (state === undefined || state.length > 1024) return null;
    const parts = state.split('.');
    const [body, signature] = parts;
    if (parts.length !== 2 || body === undefined || signature === undefined) return null;
    const expected = Buffer.from(hmacSha256Base64Url(stateSecret, body));
    const presented = Buffer.from(signature);
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null;
    let json: unknown;
    try {
      json = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    const parsed = InstallStateSchema.safeParse(json);
    if (!parsed.success) return null;
    return parsed.data.exp > Math.floor(clock.now().getTime() / 1000) ? parsed.data : null;
  }

  return {
    createInstallLink(orgId, subject) {
      assertCan(subject, 'github.manage');
      if (subject.principal.kind !== 'user') {
        return Promise.reject(new AppError('FORBIDDEN', 'Only a signed-in user can link an installation.'));
      }
      if (provider.github === null || appSlug === null) return Promise.reject(notConfigured());
      const state = sign({
        kind: 'github-install',
        orgId,
        userId: subject.principal.userId,
        nonce: randomToken(16),
        exp: Math.floor(clock.now().getTime() / 1000) + STATE_TTL_SECONDS,
      });
      const installUrl = `https://github.com/apps/${encodeURIComponent(appSlug)}/installations/new?state=${encodeURIComponent(state)}`;
      return Promise.resolve({ installUrl });
    },

    async complete(input) {
      const state = verify(input.state);
      if (state === null || input.sessionUserId === null || input.sessionUserId !== state.userId) {
        return { kind: 'sign_in' };
      }
      const org = await db.global.organizations.findById(state.orgId);
      if (org === null) return { kind: 'sign_in' };
      const membership = await db.forOrg(org.id).memberships.get(state.userId);
      if (membership === null) return { kind: 'sign_in' };
      const fail = (code: InstallErrorCode): InstallOutcome => ({ kind: 'error', orgSlug: org.slug, code });

      const subject: AuthzSubject = {
        principal: { kind: 'user', userId: state.userId, sessionId: '', isDevUser: false },
        role: membership.role,
        orgPolicy: DEFAULT_ORG_POLICY,
      };
      if (!can(subject, 'github.manage')) return fail('forbidden');
      if (provider.github === null) return fail('github_not_configured');
      if (input.setupAction !== 'install' && input.setupAction !== 'update')
        return fail('github_unavailable');
      const idText = input.installationId;
      if (
        idText === undefined ||
        !/^[1-9][0-9]{0,15}$/.test(idText) ||
        !Number.isSafeInteger(Number(idText))
      ) {
        return fail('github_unavailable');
      }
      const installationId = BigInt(idText);

      const owner = await db.global.githubInstallations.findByInstallationId(installationId);
      if (owner !== null && owner.organizationId !== org.id) return fail('conflict');

      let info;
      try {
        info = await provider.github.getInstallation(Number(idText));
      } catch {
        return fail('github_unavailable');
      }

      try {
        await db.withTransaction(async (tx) => {
          const { row, created } = await tx.forOrg(org.id).githubInstallations.upsert(installationId, {
            accountLogin: info.accountLogin,
            accountType: info.accountType,
            repositorySelection: info.repositorySelection,
            permissions: info.permissions,
            suspendedAt: info.suspendedAt,
          });
          await appendAudit(tx, {
            organizationId: org.id,
            actor: { type: 'user', id: state.userId },
            action: 'github.installation_linked',
            target: { kind: 'github_installation', id: row.id },
            outcome: 'success',
            metadata: { installationId: idText, accountLogin: info.accountLogin, created },
          });
        });
      } catch (err) {
        if (isUniqueViolation(err)) return fail('conflict');
        throw err;
      }
      return { kind: 'linked', orgSlug: org.slug };
    },

    list(orgId, subject) {
      assertCan(subject, 'repositories.read');
      return db.forOrg(orgId).githubInstallations.list();
    },

    async listCandidates(orgId, subject, installationRecordId, page) {
      assertCan(subject, 'repositories.connect');
      if (provider.github === null) throw notConfigured();
      const installation = await db.forOrg(orgId).githubInstallations.get(installationRecordId);
      if (installation === null) throw new AppError('NOT_FOUND', 'Installation not found.');
      const result = await provider.github.listInstallationRepositories(
        Number(installation.installationId),
        page,
      );
      const connected = await db.forOrg(orgId).repositories.connectedProviderRepoIds(
        installation.id,
        result.items.map((r) => r.providerRepoId),
      );
      return {
        items: result.items.map((r) => ({ ...r, alreadyConnected: connected.has(r.providerRepoId) })),
        nextCursor: result.nextCursor,
      };
    },
  };
}
