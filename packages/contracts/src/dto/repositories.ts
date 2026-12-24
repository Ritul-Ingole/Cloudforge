import { z } from 'zod';
import { IsoDateTimeSchema, UuidSchema } from '../common.js';
import { PageQuerySchema } from '../pagination.js';

/** Shown for fixture repositories so nobody mistakes them for a GitHub connection. */
export const FIXTURE_CONNECTION_LABEL = 'Local fixture — not connected to GitHub';
export const GITHUB_CONNECTION_LABEL = 'GitHub';

export const GithubAppInfoDtoSchema = z.strictObject({
  enabled: z.boolean(),
  appSlug: z.string().nullable(),
});
export type GithubAppInfoDto = z.infer<typeof GithubAppInfoDtoSchema>;

export const GithubInstallLinkDtoSchema = z.strictObject({ installUrl: z.string().min(1) });
export type GithubInstallLinkDto = z.infer<typeof GithubInstallLinkDtoSchema>;

export const GithubInstallationDtoSchema = z.strictObject({
  id: UuidSchema,
  installationId: z.number().int().positive(),
  accountLogin: z.string(),
  accountType: z.string(),
  repositorySelection: z.enum(['all', 'selected']),
  suspendedAt: IsoDateTimeSchema.nullable(),
});
export type GithubInstallationDto = z.infer<typeof GithubInstallationDtoSchema>;

export const GithubRepositoryCandidateDtoSchema = z.strictObject({
  providerRepoId: z.string(),
  fullName: z.string(),
  private: z.boolean(),
  defaultBranch: z.string(),
  alreadyConnected: z.boolean(),
});
export type GithubRepositoryCandidateDto = z.infer<typeof GithubRepositoryCandidateDtoSchema>;

export const FixtureDtoSchema = z.strictObject({ name: z.string(), description: z.string() });
export type FixtureDto = z.infer<typeof FixtureDtoSchema>;

export const RepositoryDtoSchema = z.strictObject({
  id: UuidSchema,
  provider: z.enum(['github', 'local_fixture']),
  fullName: z.string(),
  defaultBranch: z.string(),
  isPrivate: z.boolean(),
  trustedForBuild: z.boolean(),
  connectionLabel: z.string(),
  createdAt: IsoDateTimeSchema,
  disconnectedAt: IsoDateTimeSchema.nullable(),
});
export type RepositoryDto = z.infer<typeof RepositoryDtoSchema>;

export const RefDtoSchema = z.strictObject({
  type: z.enum(['branch', 'pull_request']),
  name: z.string(),
  commitSha: z.string(),
  pullRequestNumber: z.number().int().nullable(),
  title: z.string().nullable(),
});
export type RefDto = z.infer<typeof RefDtoSchema>;

/** Fixture names are directory names: lowercase letters, digits and `-`. */
export const FixtureNameSchema = z.string().regex(/^[a-z0-9-]{1,64}$/, 'must be a fixture name');

/** The request carries only identifiers: name, visibility and branch always come from the provider. */
export const ConnectRepositoryRequestSchema = z.discriminatedUnion('provider', [
  z.strictObject({ provider: z.literal('local_fixture'), fixtureName: FixtureNameSchema }),
  z.strictObject({
    provider: z.literal('github'),
    installationRecordId: UuidSchema,
    providerRepoId: z.string().regex(/^[0-9]{1,20}$/, 'must be a numeric repository id'),
  }),
]);
export type ConnectRepositoryRequest = z.infer<typeof ConnectRepositoryRequestSchema>;

export const UpdateRepositoryRequestSchema = z.strictObject({ trustedForBuild: z.boolean() });
export type UpdateRepositoryRequest = z.infer<typeof UpdateRepositoryRequestSchema>;

const BooleanQuerySchema = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

export const ListRepositoriesQuerySchema = PageQuerySchema.extend({
  cursor: z.string().min(1).max(512).optional(),
  includeDisconnected: BooleanQuerySchema,
});
export type ListRepositoriesQuery = z.infer<typeof ListRepositoriesQuerySchema>;

export const ListRefsQuerySchema = PageQuerySchema.extend({
  cursor: z.string().min(1).max(2048).optional(),
  type: z.enum(['branch', 'pull_request']),
});
export type ListRefsQuery = z.infer<typeof ListRefsQuerySchema>;

/** Candidate repositories use the provider's own opaque cursor. */
export const ListCandidatesQuerySchema = PageQuerySchema.extend({
  cursor: z.string().min(1).max(2048).optional(),
});
export type ListCandidatesQuery = z.infer<typeof ListCandidatesQuerySchema>;

/** `POST /webhooks/github` answers 202 for a delivery that was accepted. */
export const GithubWebhookAcceptedSchema = z.strictObject({ status: z.literal('accepted') });
export type GithubWebhookAccepted = z.infer<typeof GithubWebhookAcceptedSchema>;

/** `POST /webhooks/github` answers 200 for a delivery seen before or one that needs no action. */
export const GithubWebhookSeenSchema = z.strictObject({ status: z.enum(['duplicate', 'ignored']) });
export type GithubWebhookSeen = z.infer<typeof GithubWebhookSeenSchema>;
