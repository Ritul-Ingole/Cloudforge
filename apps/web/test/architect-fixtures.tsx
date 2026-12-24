import type { AiProposalDto, SpecRevisionDto } from '@cloudforge/contracts';
import { ANALYSIS_ID, PROJECT_ID, base, makeProject, makeSpec, page, uuid } from './projects-fixtures';
import { makeMeta } from './test-utils';

export const PROPOSAL_ID = uuid(900);
export const YAML = 'apiVersion: cloudforge.dev/v1\nkind: EnvironmentSpec\nmetadata:\n  name: ai-proposal\n';

export function makeProposal(over: Partial<AiProposalDto> = {}): AiProposalDto {
  return {
    id: PROPOSAL_ID,
    projectId: PROJECT_ID,
    status: 'valid',
    proposal: {
      summary: 'Draft with 3 components: api, db, web.',
      spec: null,
      assumptions: [{ text: 'Component api is a container-service.', evidence: ['E2', 'user'] }],
      questions: [],
      unsupportedRequests: [],
      confidence: 'high',
    },
    specYaml: YAML,
    validation: { issues: [], compileIssues: [], policy: [] },
    provider: 'mock',
    modelId: null,
    promptTemplateVersion: 'architect-v1',
    createdAt: '2027-01-05T10:00:00.000Z',
    expiresAt: '2027-02-04T10:00:00.000Z',
    ...over,
  };
}

export function makeRevision(specId: string, revision: number): SpecRevisionDto {
  return {
    id: uuid(700 + revision),
    specId,
    revision,
    source: 'manual',
    contentYaml: YAML,
    specDigest: 'a'.repeat(64),
    warnings: [],
    createdBy: { kind: 'user', id: uuid(1), displayName: 'Alice' },
    createdAt: '2027-01-05T10:00:00.000Z',
  };
}

export const usage = (requests = 3) => ({
  windowStart: '2027-01-05T10:00:00.000Z',
  requests,
  inputTokens: 1000,
  outputTokens: 200,
  estimatedCostUsd: '0',
  limits: { requestsPerHour: 20, tokensPerDay: 200000 },
});

export const metaWith = (aiProvider: 'disabled' | 'mock' | 'bedrock') => {
  const meta = makeMeta();
  return { ...meta, features: { ...meta.features, aiProvider } };
};

export const SPEC = makeSpec(1, { name: 'notes-spec', latestRevision: 2 });

/** The routes every S-10 test needs; a test adds or replaces entries. */
export function architectRoutes(over: Record<string, unknown> = {}) {
  return {
    'GET /v1/meta': { body: metaWith('mock') },
    [`GET ${base}/projects/${PROJECT_ID}`]: { body: makeProject() },
    [`GET ${base}/ai/usage`]: { body: usage() },
    [`GET ${base}/projects/${PROJECT_ID}/specs`]: { body: page([SPEC]) },
    [`GET ${base}/specs/${SPEC.id}/revisions`]: {
      body: page([makeRevision(SPEC.id, 2), makeRevision(SPEC.id, 1)]),
    },
    ...over,
  } as never;
}

export { ANALYSIS_ID, PROJECT_ID, base };
