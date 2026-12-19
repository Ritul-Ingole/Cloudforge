import { recordDomainEvent } from '@cloudforge/db';
import type { TxDb } from '@cloudforge/db';
import { z } from 'zod';
import type { ServiceDeps } from '../deps.js';
import type { EnvironmentIntents } from '../ports/environment-intents.js';

export type GithubWebhookResult = { status: 'processed' | 'ignored' | 'failed' | 'duplicate' };

export type GithubWebhookService = {
  /**
   * Records and processes one delivery. `payload` is the parsed JSON body and `payloadDigest` the
   * SHA-256 of its raw bytes; the payload itself is never stored.
   */
  handle(input: {
    deliveryId: string;
    event: string;
    payload: unknown;
    payloadDigest: string;
  }): Promise<GithubWebhookResult>;
};

type Outcome = { status: 'processed' | 'ignored'; organizationId: string | null };

const PROVIDER = 'github';
const MAX_ATTEMPTS = 3;
const SHA = /^[0-9a-f]{40}$/;
const ZERO_SHA = '0'.repeat(40);

// Payloads evolve, so unknown fields are allowed and only the fields read here are checked.
const Id = z.number().int().positive();
const Installation = z.looseObject({ id: Id });
const Repo = z.looseObject({ id: Id });
const InstallationEvent = z.looseObject({ action: z.string(), installation: Installation });
const InstallationReposEvent = z.looseObject({
  action: z.string(),
  installation: Installation,
  repositories_removed: z.array(Repo).optional(),
});
const PullRequestEvent = z.looseObject({
  action: z.string(),
  pull_request: z.looseObject({ number: Id, head: z.looseObject({ sha: z.string().regex(SHA) }) }),
  repository: Repo,
  installation: Installation,
});
const PushEvent = z.looseObject({
  ref: z.string(),
  after: z.string().regex(SHA),
  deleted: z.boolean().optional(),
  repository: Repo,
  installation: Installation,
});
const Envelope = z.looseObject({ action: z.string().optional() });

/** A payload that does not have the fields this event needs. */
class PayloadInvalid extends Error {}

function parse<S extends z.ZodType>(schema: S, payload: unknown): z.infer<S> {
  const result = schema.safeParse(payload);
  if (!result.success) throw new PayloadInvalid('payload does not match the event schema');
  return result.data;
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

/**
 * Handles GitHub webhook deliveries (REPO_INTELLIGENCE section 10). A delivery is claimed by its
 * unique `(provider, deliveryId)` row and processed in the same transaction. A failed delivery that
 * GitHub redelivers is processed again on the same row; a processed or ignored one runs nothing.
 *
 * @see docs/specs/REPO_INTELLIGENCE.md#10-webhook-handling
 */
export function createGithubWebhookService(
  deps: ServiceDeps & { intents: EnvironmentIntents },
): GithubWebhookService {
  const { db, clock, logger, intents } = deps;

  async function process(tx: TxDb, event: string, payload: unknown): Promise<Outcome> {
    const now = clock.now();

    /** The organization of a known, not deleted installation; null otherwise. */
    async function installationOf(installationId: number) {
      const row = await tx.global.githubInstallations.findByInstallationId(BigInt(installationId));
      return row === null || row.deletedAt !== null ? null : row;
    }
    const ignored = (organizationId: string | null = null): Outcome => ({
      status: 'ignored',
      organizationId,
    });
    const processed = (organizationId: string): Outcome => ({ status: 'processed', organizationId });

    /** Moves environments to a new head commit and announces updates. Returns how many changed. */
    async function updateLatest(
      organizationId: string,
      envs: { id: string; latestCommitSha: string | null; currentCommitSha: string | null }[],
      sha: string,
    ): Promise<number> {
      let changed = 0;
      for (const env of envs) {
        if (env.latestCommitSha === sha) continue;
        await tx.forOrg(organizationId).environments.setLatestCommit(env.id, sha);
        changed += 1;
        if (env.currentCommitSha !== sha) {
          await recordDomainEvent(tx, {
            organizationId,
            type: 'environment.update_available',
            subject: { kind: 'environment', id: env.id },
            environmentId: env.id,
            data: { environmentId: env.id, latestCommitSha: sha },
          });
        }
      }
      return changed;
    }

    switch (event) {
      case 'installation': {
        const p = parse(InstallationEvent, payload);
        const install = await installationOf(p.installation.id);
        if (install === null) return ignored();
        const org = install.organizationId;
        const id = BigInt(p.installation.id);
        if (p.action === 'deleted') {
          await tx.global.githubInstallations.markDeleted(id, now);
          await tx.forOrg(org).repositories.disconnectByInstallation(install.id, now);
          return processed(org);
        }
        if (p.action === 'suspend') {
          await tx.global.githubInstallations.setSuspended(id, now);
          return processed(org);
        }
        if (p.action === 'unsuspend') {
          await tx.global.githubInstallations.setSuspended(id, null);
          return processed(org);
        }
        return ignored(org);
      }

      case 'installation_repositories': {
        const p = parse(InstallationReposEvent, payload);
        const install = await installationOf(p.installation.id);
        if (install === null) return ignored();
        const org = install.organizationId;
        if (p.action !== 'removed') return ignored(org);
        const ids = (p.repositories_removed ?? []).map((r) => String(r.id));
        const count = await tx.forOrg(org).repositories.disconnectByProviderRepoIds(install.id, ids, now);
        return count > 0 ? processed(org) : ignored(org);
      }

      case 'pull_request': {
        const p = parse(PullRequestEvent, payload);
        const updating = ['opened', 'reopened', 'synchronize'].includes(p.action);
        if (!updating && p.action !== 'closed') return ignored();
        const install = await installationOf(p.installation.id);
        if (install === null) return ignored();
        const org = install.organizationId;
        const repo = await tx
          .forOrg(org)
          .repositories.findConnectedGithub(install.id, String(p.repository.id));
        if (repo === null) return ignored(org);
        const envs = await tx.forOrg(org).environments.findLiveByPullRequest(repo.id, p.pull_request.number);
        if (envs.length === 0) return ignored(org);
        if (p.action === 'closed') {
          for (const env of envs) {
            await intents.requestDelete(
              {
                organizationId: org,
                environmentId: env.id,
                reason: 'pr_closed',
                actor: { type: 'system', id: 'github-webhook' },
              },
              tx,
            );
          }
          return processed(org);
        }
        const changed = await updateLatest(org, envs, p.pull_request.head.sha);
        return changed > 0 ? processed(org) : ignored(org);
      }

      case 'push': {
        const p = parse(PushEvent, payload);
        const prefix = 'refs/heads/';
        if (!p.ref.startsWith(prefix)) return ignored();
        const install = await installationOf(p.installation.id);
        if (install === null) return ignored();
        const org = install.organizationId;
        const repo = await tx
          .forOrg(org)
          .repositories.findConnectedGithub(install.id, String(p.repository.id));
        if (repo === null) return ignored(org);
        if (p.deleted === true || p.after === ZERO_SHA) {
          logger.info({ organizationId: org, repositoryId: repo.id }, 'branch deleted; no action taken');
          return ignored(org);
        }
        const envs = await tx.forOrg(org).environments.findLiveByBranch(repo.id, p.ref.slice(prefix.length));
        const changed = await updateLatest(org, envs, p.after);
        return changed > 0 ? processed(org) : ignored(org);
      }

      default:
        return ignored();
    }
  }

  /** Records the delivery as failed (new row, or the same row when it was already failed). */
  async function recordFailure(
    input: { deliveryId: string; event: string; payloadDigest: string; action: string | null },
    errorCode: string,
  ): Promise<void> {
    await db.withTransaction(async (tx) => {
      const existing = await tx.global.inboundWebhooks.findByDelivery(PROVIDER, input.deliveryId);
      if (existing === null) {
        await tx.global.inboundWebhooks.create({
          provider: PROVIDER,
          deliveryId: input.deliveryId,
          event: input.event,
          action: input.action,
          status: 'failed',
          payloadDigest: input.payloadDigest,
          errorCode,
          processedAt: clock.now(),
        });
      } else if (existing.status === 'failed') {
        await tx.global.inboundWebhooks.markStatus(existing.id, 'failed', clock.now(), errorCode);
      }
    });
  }

  return {
    async handle(input) {
      const action = Envelope.safeParse(input.payload).data?.action?.slice(0, 60) ?? null;
      const event = input.event.slice(0, 60);
      const meta = { event, action, payloadDigest: input.payloadDigest };

      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        try {
          return await db.withTransaction(async (tx): Promise<GithubWebhookResult> => {
            const existing = await tx.global.inboundWebhooks.findByDelivery(PROVIDER, input.deliveryId);
            let rowId: string;
            if (existing === null) {
              const created = await tx.global.inboundWebhooks.create({
                provider: PROVIDER,
                deliveryId: input.deliveryId,
                ...meta,
                status: 'received',
              });
              rowId = created.id;
            } else {
              // Only a failed delivery may run again; the claim itself decides between racers.
              const claimed =
                existing.status === 'failed' &&
                (await tx.global.inboundWebhooks.reclaimFailed(existing.id, {
                  ...meta,
                  organizationId: null,
                }));
              if (!claimed) return { status: 'duplicate' };
              rowId = existing.id;
            }
            const outcome = await process(tx, event, input.payload);
            await tx.global.inboundWebhooks.markStatus(
              rowId,
              outcome.status,
              clock.now(),
              undefined,
              outcome.organizationId,
            );
            return { status: outcome.status };
          });
        } catch (err) {
          // A concurrent delivery with the same ID inserted first: look again at the committed row.
          if (isUniqueViolation(err) && attempt < MAX_ATTEMPTS) continue;
          const errorCode = err instanceof PayloadInvalid ? 'payload_invalid' : 'processing_error';
          // Only the delivery ID, event and error class are logged, never the payload or the error text.
          logger.warn({ deliveryId: input.deliveryId, event, errorCode }, 'github webhook processing failed');
          try {
            await recordFailure(
              { deliveryId: input.deliveryId, event, action, payloadDigest: input.payloadDigest },
              errorCode,
            );
          } catch {
            logger.error(
              { deliveryId: input.deliveryId, event },
              'github webhook failure could not be recorded',
            );
          }
          return { status: 'failed' };
        }
      }
      return { status: 'failed' };
    },
  };
}
