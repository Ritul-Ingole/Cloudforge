import type { FixtureDto } from '@cloudforge/contracts';

/** Descriptions from SAMPLE_APP sections 1 and 2. Unknown directories get an empty description. */
const DESCRIPTIONS: Record<string, string> = {
  'demo-notes': 'End-to-end demo application: web, API and seeded Postgres database',
  'compose-basic': 'Docker Compose subset',
  'node-single': 'Single Node.js service',
  'unsupported-python': 'Unsupported layout',
  'cycle-manifest': 'Dependency cycle finding',
  'ambiguous-manifest': 'Ambiguous manifest',
  'too-many-services': 'Service limit',
  malicious: 'Untrusted-content handling',
};

export function toFixtureDto(fixture: { name: string }): FixtureDto {
  return {
    name: fixture.name,
    description: Object.hasOwn(DESCRIPTIONS, fixture.name) ? (DESCRIPTIONS[fixture.name] ?? '') : '',
  };
}
