import { AnalysisResultSchema, ComponentOverridesDocSchema } from '@cloudforge/contracts';
import type {
  CreateSpecRequest,
  CreateSpecRevisionRequest,
  PrincipalRef,
  SpecValidationResultDto,
  ValidateSpecRequest,
} from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { AppErrorDetail } from '@cloudforge/core';
import type { SpecRevisionRow, SpecRow, TxDb } from '@cloudforge/db';
import { normalizeSpec, parseSpecYaml, specToYaml } from '@cloudforge/spec';
import type { Issue, NormalizedSpec } from '@cloudforge/spec';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import type { AnalysisToolsPort } from '../ports/analysis-tools.js';
import { actorOf } from './audit-actor.js';
import { specDigestOf } from './compile-context.js';
import { principalRef } from './environments.js';

export type SpecRevisionView = { row: SpecRevisionRow; warnings: Issue[]; createdBy: PrincipalRef };

export type SpecService = {
  create(
    orgId: string,
    subject: AuthzSubject,
    projectId: string,
    input: CreateSpecRequest,
  ): Promise<{ spec: SpecRow; revision: SpecRevisionView }>;
  list(
    orgId: string,
    subject: AuthzSubject,
    projectId: string,
    includeArchived: boolean,
    after: { k: string; id: string } | null,
    take: number,
  ): Promise<SpecRow[]>;
  get(orgId: string, subject: AuthzSubject, specId: string): Promise<SpecRow>;
  listRevisions(
    orgId: string,
    subject: AuthzSubject,
    specId: string,
    afterRevision: number | null,
    take: number,
  ): Promise<SpecRevisionView[]>;
  getRevision(
    orgId: string,
    subject: AuthzSubject,
    specId: string,
    revision: number,
  ): Promise<SpecRevisionView>;
  createRevision(
    orgId: string,
    subject: AuthzSubject,
    specId: string,
    input: CreateSpecRevisionRequest,
  ): Promise<SpecRevisionView>;
  /** Blocked while non-deleted environments use the spec; archiving twice changes nothing. */
  archive(orgId: string, subject: AuthzSubject, specId: string): Promise<SpecRow>;
  validate(
    orgId: string,
    subject: AuthzSubject,
    input: ValidateSpecRequest,
  ): Promise<SpecValidationResultDto>;
};

/** The specification's size limit (`parseSpecYaml` enforces the same number on bytes). */
const MAX_SPEC_BYTES = 65_536;
const SCHEMA_VERSION = 'cloudforge.dev/v1';

const notFound = (what: string): AppError => new AppError('NOT_FOUND', `${what} not found.`);

const toDetail = (i: Issue): AppErrorDetail => ({
  ...(i.path === undefined ? {} : { path: i.path }),
  code: i.code,
  message: i.message,
});

const specInvalid = (issues: Issue[]): AppError =>
  new AppError('SPEC_INVALID', 'The spec is invalid.', {
    details: issues.filter((i) => i.severity === 'error').map(toDetail),
  });

const targetNotFound = (name: string): Issue => ({
  path: '/spec/target',
  code: 'compile.target_not_found',
  message: `No enabled target named "${name}" exists in this organization.`,
  severity: 'error',
});

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

type Checked =
  { ok: true; spec: NormalizedSpec; digest: string; warnings: Issue[] } | { ok: false; issues: Issue[] };

/**
 * Spec use cases: documents, revisions, validation and drafts from analyses.
 *
 * @see docs/specs/API.md#7-repositories-projects-analyses-and-specs
 */
export function createSpecService(deps: ServiceDeps & { tools: AnalysisToolsPort }): SpecService {
  const { db, tools } = deps;

  /** Size limit first (`413`), then structure, then the target check. */
  async function check(tx: Pick<TxDb, 'forOrg'>, orgId: string, yaml: string): Promise<Checked> {
    if (new TextEncoder().encode(yaml).length > MAX_SPEC_BYTES) {
      throw new AppError('PAYLOAD_TOO_LARGE', 'The spec is larger than 64 KiB.');
    }
    const parsed = parseSpecYaml(yaml);
    if (!parsed.ok) return { ok: false, issues: parsed.issues };
    const target = await tx.forOrg(orgId).targets.getByName(parsed.spec.spec.target);
    if (target === null || !target.enabled)
      return { ok: false, issues: [targetNotFound(parsed.spec.spec.target)] };
    const spec = normalizeSpec(parsed.spec);
    return { ok: true, spec, digest: specDigestOf(spec), warnings: parsed.warnings };
  }

  async function revisionView(
    orgId: string,
    row: SpecRevisionRow,
    warnings?: Issue[],
  ): Promise<SpecRevisionView> {
    let found = warnings;
    if (found === undefined) {
      const parsed = parseSpecYaml(row.contentYaml);
      found = parsed.ok ? parsed.warnings : [];
    }
    return {
      row,
      warnings: found,
      createdBy: await principalRef(db, orgId, {
        userId: row.createdByUserId,
        apiKeyId: row.createdByApiKeyId,
      }),
    };
  }

  /**
   * The proposal a spec is saved from. It must belong to the same project and have not expired. An unknown, expired or
   * foreign proposal is `NOT_FOUND`. A proposal with no spec is `SPEC_INVALID` (422) with the detail `proposal.no_spec`.
   */
  async function usableProposal(
    tx: Pick<TxDb, 'forOrg'>,
    orgId: string,
    proposalId: string,
    projectId: string,
  ): Promise<{ id: string; specYaml: string }> {
    const row = await tx.forOrg(orgId).aiProposals.get(proposalId);
    if (
      row === null ||
      row.projectId !== projectId ||
      row.expiresAt.getTime() <= deps.clock.now().getTime()
    ) {
      throw notFound('AI proposal');
    }
    if (row.specYaml === null) {
      throw specInvalid([
        {
          path: '/aiProposalId',
          code: 'proposal.no_spec',
          message: 'The proposal has no spec to save.',
          severity: 'error',
        },
      ]);
    }
    return { id: row.id, specYaml: row.specYaml };
  }

  /** A draft from an analysis, with the project's overrides applied. */
  async function draftYaml(
    tx: TxDb,
    orgId: string,
    projectId: string,
    input: { name: string; analysisId: string },
  ) {
    const org = tx.forOrg(orgId);
    const analysis = await org.analyses.get(input.analysisId);
    if (analysis === null || analysis.projectId !== projectId) throw notFound('Analysis');
    const stored = AnalysisResultSchema.safeParse(analysis.result);
    if (analysis.status !== 'succeeded' || !stored.success) {
      throw specInvalid([
        {
          path: '/fromAnalysisId',
          code: 'draft.analysis_not_ready',
          message: 'The analysis has no usable result.',
          severity: 'error',
        },
      ]);
    }
    const overridesRow = await org.componentOverrides.getByProject(projectId);
    const overrides = ComponentOverridesDocSchema.parse(
      overridesRow === null ? { components: {}, edges: { add: [], remove: [] } } : overridesRow.overrides,
    );
    const effective = tools.applyOverrides(stored.data, overrides);
    const targets = await org.targets.list();
    const target = targets.find((t) => t.enabled);
    if (target === undefined) throw specInvalid([targetNotFound('(none)')]);
    const draft = tools.draftSpecFromAnalysis(effective, { name: input.name, target: target.name });
    if (!draft.ok) throw specInvalid(draft.issues);
    return specToYaml(draft.spec);
  }

  return {
    async create(orgId, subject, projectId, input) {
      assertCan(subject, 'specs.write');
      const actor = actorOf(subject.principal);
      if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
      const createdBy = {
        createdByUserId: actor.kind === 'user' ? actor.userId : null,
        createdByApiKeyId: actor.kind === 'api_key' ? actor.apiKeyId : null,
      };
      const conflict = new AppError('CONFLICT', 'A spec with this name already exists in the project.');
      try {
        const created = await db.withTransaction(async (tx) => {
          const org = tx.forOrg(orgId);
          const project = await org.projects.get(projectId);
          if (project === null || project.archivedAt !== null) throw notFound('Project');
          if ((await org.specs.getByName(project.id, input.name)) !== null) throw conflict;

          let yaml: string;
          let source: 'manual' | 'analysis' | 'ai_proposal';
          let aiProposalId: string | null = null;
          if ('contentYaml' in input) {
            yaml = input.contentYaml;
            source = 'manual';
          } else if ('aiProposalId' in input) {
            const proposal = await usableProposal(tx, orgId, input.aiProposalId, project.id);
            yaml = proposal.specYaml;
            source = 'ai_proposal';
            aiProposalId = proposal.id;
          } else {
            yaml = await draftYaml(tx, orgId, project.id, {
              name: input.name,
              analysisId: input.fromAnalysisId,
            });
            source = 'analysis';
          }
          const checked = await check(tx, orgId, yaml);
          if (!checked.ok) throw specInvalid(checked.issues);

          const spec = await org.specs.create({
            projectId: project.id,
            name: input.name,
            createdByUserId: createdBy.createdByUserId,
          });
          if ((await org.specs.bumpRevision(spec.id, 0)) !== 1)
            throw new AppError('VERSION_CONFLICT', 'Retry.');
          const revision = await org.specRevisions.insert({
            specId: spec.id,
            revision: 1,
            source,
            contentYaml: yaml,
            normalized: checked.spec,
            specDigest: checked.digest,
            schemaVersion: SCHEMA_VERSION,
            aiProposalId,
            ...createdBy,
          });
          return { specId: spec.id, revision, warnings: checked.warnings };
        });
        const spec = await db.forOrg(orgId).specs.get(created.specId);
        if (spec === null) throw notFound('Spec');
        return { spec, revision: await revisionView(orgId, created.revision, created.warnings) };
      } catch (err) {
        if (isUniqueViolation(err)) throw conflict;
        throw err;
      }
    },

    async list(orgId, subject, projectId, includeArchived, after, take) {
      assertCan(subject, 'specs.read');
      const org = db.forOrg(orgId);
      if ((await org.projects.get(projectId)) === null) throw notFound('Project');
      return org.specs.listPage(projectId, includeArchived, { after, take });
    },

    async get(orgId, subject, specId) {
      assertCan(subject, 'specs.read');
      const spec = await db.forOrg(orgId).specs.get(specId);
      if (spec === null) throw notFound('Spec');
      return spec;
    },

    async listRevisions(orgId, subject, specId, afterRevision, take) {
      assertCan(subject, 'specs.read');
      const org = db.forOrg(orgId);
      if ((await org.specs.get(specId)) === null) throw notFound('Spec');
      const rows = await org.specRevisions.listPage(specId, { after: afterRevision, take });
      return Promise.all(rows.map((row) => revisionView(orgId, row)));
    },

    async getRevision(orgId, subject, specId, revision) {
      assertCan(subject, 'specs.read');
      const row = await db.forOrg(orgId).specRevisions.getByRevision(specId, revision);
      if (row === null) throw notFound('Spec revision');
      return revisionView(orgId, row);
    },

    async createRevision(orgId, subject, specId, input) {
      assertCan(subject, 'specs.write');
      const actor = actorOf(subject.principal);
      if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
      const { row, warnings } = await db.withTransaction(async (tx) => {
        const org = tx.forOrg(orgId);
        const spec = await org.specs.lock(specId);
        if (spec === null) throw notFound('Spec');
        if (spec.archivedAt !== null) throw new AppError('CONFLICT', 'The spec is archived.');
        if (spec.latestRevision !== input.baseRevision) {
          throw new AppError('VERSION_CONFLICT', 'The spec has a newer revision.', {
            details: [
              {
                path: '/baseRevision',
                code: 'stale_revision',
                message: 'The base revision is not the latest.',
                meta: { latestRevision: spec.latestRevision },
              },
            ],
          });
        }
        if (input.aiProposalId !== undefined) {
          const project = await org.projects.get(spec.projectId);
          if (project === null) throw notFound('Project');
          await usableProposal(tx, orgId, input.aiProposalId, project.id);
        }
        const checked = await check(tx, orgId, input.contentYaml);
        if (!checked.ok) throw specInvalid(checked.issues);
        if ((await org.specs.bumpRevision(spec.id, spec.latestRevision)) !== 1) {
          throw new AppError('VERSION_CONFLICT', 'The spec has a newer revision.');
        }
        const inserted = await org.specRevisions.insert({
          specId: spec.id,
          revision: spec.latestRevision + 1,
          source: input.aiProposalId === undefined ? 'manual' : 'ai_proposal',
          contentYaml: input.contentYaml,
          normalized: checked.spec,
          specDigest: checked.digest,
          schemaVersion: SCHEMA_VERSION,
          aiProposalId: input.aiProposalId ?? null,
          createdByUserId: actor.kind === 'user' ? actor.userId : null,
          createdByApiKeyId: actor.kind === 'api_key' ? actor.apiKeyId : null,
        });
        return { row: inserted, warnings: checked.warnings };
      });
      return revisionView(orgId, row, warnings);
    },

    async archive(orgId, subject, specId) {
      assertCan(subject, 'specs.write');
      await db.withTransaction(async (tx) => {
        const org = tx.forOrg(orgId);
        const spec = await org.specs.lock(specId);
        if (spec === null) throw notFound('Spec');
        if (spec.archivedAt !== null) return;
        if ((await org.environments.countNotDeletedBySpec(specId)) > 0) {
          throw new AppError('CONFLICT', 'Delete the environments that use this spec first.', {
            details: [{ path: '/specId', code: 'has_environments', message: 'Environments still use it.' }],
          });
        }
        await org.specs.archive(specId, deps.clock.now());
      });
      const spec = await db.forOrg(orgId).specs.get(specId);
      if (spec === null) throw notFound('Spec');
      return spec;
    },

    async validate(orgId, subject, input) {
      assertCan(subject, 'specs.read');
      if (input.projectId !== undefined && (await db.forOrg(orgId).projects.get(input.projectId)) === null) {
        throw notFound('Project');
      }
      const checked = await check(db, orgId, input.contentYaml);
      if (!checked.ok) return { valid: false, issues: checked.issues, specDigest: null, normalized: null };
      return {
        valid: true,
        issues: checked.warnings,
        specDigest: checked.digest,
        normalized: { ...checked.spec },
      };
    },
  };
}
