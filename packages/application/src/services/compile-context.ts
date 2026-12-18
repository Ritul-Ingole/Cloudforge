import { DEFAULT_ORG_POLICY, OrgPolicySettingsSchema, TargetConfigSchema } from '@cloudforge/contracts';
import type { OrgPolicySettings, PlanningProfile } from '@cloudforge/contracts';
import { MODULE_CATALOG, pricingFor } from '@cloudforge/compiler';
import type { CompileInput } from '@cloudforge/compiler';
import { AppError, canonicalJson, sha256Hex } from '@cloudforge/core';
import type { EnvironmentRow, SpecRevisionRow, TxDb } from '@cloudforge/db';
import { normalizeSpec, parseSpecYaml } from '@cloudforge/spec';
import type { NormalizedSpec } from '@cloudforge/spec';

/** Everything `compile()` needs, before it is put in order. */
export type CompileParts = {
  organizationId: string;
  environment: { id: string; name: string };
  action: 'create' | 'update';
  spec: NormalizedSpec;
  commitSha: string;
  target: CompileInput['target'];
  orgPolicy: { version: number; settings: OrgPolicySettings };
  secretNames: string[];
  repositoryTrustedForBuild: boolean;
  requestedProfile: PlanningProfile | undefined;
};

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** `sha256Hex(canonicalJson(normalizeSpec(spec)))`. */
export function specDigestOf(spec: NormalizedSpec): string {
  return sha256Hex(canonicalJson(spec));
}

/**
 * Pure assembly of the compiler input: secret names sorted by code point, the profile defaulted from
 * the spec, pricing and catalog attached. The same parts always give the same input.
 *
 * @see docs/specs/COMPILER.md#1-inputs-and-outputs
 */
export function assembleCompileInput(parts: CompileParts): CompileInput {
  return {
    organizationId: parts.organizationId,
    environment: parts.environment,
    action: parts.action,
    spec: parts.spec,
    specDigest: specDigestOf(parts.spec),
    commitSha: parts.commitSha,
    target: parts.target,
    orgPolicy: parts.orgPolicy,
    availableSecretNames: [...parts.secretNames].sort(byCodePoint),
    repositoryTrustedForBuild: parts.repositoryTrustedForBuild,
    requestedProfile: parts.requestedProfile ?? parts.spec.planningProfile,
    catalog: MODULE_CATALOG,
    pricing: pricingFor(parts.target.kind, parts.spec.region),
  };
}

/**
 * Loads target, org policy, secret names and repository trust for an environment and assembles the
 * compiler input. The spec revision is parsed again from its YAML so the normalized spec is typed.
 *
 * @see docs/specs/COMPILER.md#1-inputs-and-outputs
 */
export async function buildCompileInput(ctx: {
  tx: TxDb;
  organizationId: string;
  environment: EnvironmentRow;
  specRevision: SpecRevisionRow;
  commitSha: string;
  requestedProfile?: PlanningProfile;
  action: 'create' | 'update';
}): Promise<CompileInput> {
  const org = ctx.tx.forOrg(ctx.organizationId);
  const { environment } = ctx;

  const target = await org.targets.get(environment.targetId);
  if (target === null) throw new AppError('INTERNAL', 'The target of the environment is missing.');
  const config = TargetConfigSchema.safeParse(target.config);
  if (!config.success) throw new AppError('INTERNAL', 'Stored target configuration is invalid.');

  const parsed = parseSpecYaml(ctx.specRevision.contentYaml);
  if (!parsed.ok) throw new AppError('INTERNAL', 'A stored spec revision is invalid.');

  const policyRow = await org.orgPolicies.get();
  const policySettings =
    policyRow === null ? DEFAULT_ORG_POLICY : OrgPolicySettingsSchema.parse(policyRow.settings);

  const project = await org.projects.get(environment.projectId);
  const repository = project === null ? null : await org.repositories.get(project.repositoryId);
  if (repository === null) throw new AppError('INTERNAL', 'The repository of the environment is missing.');

  return assembleCompileInput({
    organizationId: ctx.organizationId,
    environment: { id: environment.id, name: environment.name },
    action: ctx.action,
    spec: normalizeSpec(parsed.spec),
    commitSha: ctx.commitSha,
    target: {
      id: target.id,
      name: target.name,
      kind: target.kind,
      enabled: target.enabled,
      configVersion: target.configVersion,
      config: config.data,
    },
    orgPolicy: { version: policyRow?.version ?? 1, settings: policySettings },
    secretNames: await org.secrets.listNames('org'),
    repositoryTrustedForBuild: repository.trustedForBuild,
    requestedProfile: ctx.requestedProfile,
  });
}
