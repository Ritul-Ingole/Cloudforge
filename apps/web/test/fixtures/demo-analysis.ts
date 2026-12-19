import type { AnalysisComponent, AnalysisResult } from '@cloudforge/contracts';

const component = (
  o: Partial<AnalysisComponent> & Pick<AnalysisComponent, 'name' | 'type'>,
): AnalysisComponent => ({
  build: null,
  image: null,
  port: null,
  expose: 'internal',
  healthCheck: null,
  env: [],
  postgres: null,
  confidence: 'high',
  fieldConfidence: {},
  evidence: [],
  ...o,
});

/** The demo-notes result: web -> api -> db, with one inferred and one override edge added. */
export const DEMO_ANALYSIS: AnalysisResult = {
  analyzerVersion: '1.0.0',
  layout: 'compose',
  status: 'succeeded',
  rootPath: '.',
  commitSha: '1fb377d0a1b2c3d4e5f60718293a4b5c6d7e8f90',
  treeDigest: 'a'.repeat(64),
  components: [
    component({
      name: 'web',
      type: 'container-service',
      port: 3000,
      expose: 'public',
      confidence: 'medium',
      evidence: ['E1'],
    }),
    component({ name: 'api', type: 'container-service', port: 8080, evidence: ['E2'] }),
    component({
      name: 'db',
      type: 'postgres',
      postgres: { database: 'notes', user: 'notes' },
      confidence: 'low',
      evidence: ['E3'],
    }),
  ],
  edges: [
    {
      from: 'web',
      to: 'api',
      kind: 'dependsOn',
      provenance: 'compose.depends_on',
      confidence: 'high',
      evidence: ['E1'],
    },
    {
      from: 'api',
      to: 'db',
      kind: 'dependsOn',
      provenance: 'manifest',
      confidence: 'high',
      evidence: ['E2'],
    },
    {
      from: 'api',
      to: 'db',
      kind: 'reference',
      provenance: 'inferred.env_host',
      confidence: 'medium',
      evidence: ['E3'],
    },
    { from: 'web', to: 'db', kind: 'dependsOn', provenance: 'override', confidence: 'low', evidence: [] },
  ],
  evidence: [
    { id: 'E1', file: 'docker-compose.yml', pointer: '/services/web', line: 12, note: 'web depends_on api' },
    { id: 'E2', file: 'docker-compose.yml', pointer: null, line: 31, note: 'api listens on 8080' },
    { id: 'E3', file: 'api/.env.example', pointer: null, line: null, note: 'DATABASE_URL points at host db' },
  ],
  findings: [
    {
      code: 'ENV_REQUIRES_INPUT',
      severity: 'warning',
      message: 'JWT_SECRET needs a value.',
      file: 'api/.env.example',
    },
    { code: 'PORT_DEFAULTED', severity: 'info', message: 'The web port was assumed.' },
  ],
  suggestions: [{ code: 'ADD_MANIFEST', message: 'Add a cloudforge.yaml manifest to remove guesses.' }],
  stats: { filesScanned: 42, bytesScanned: 10_240 },
};
