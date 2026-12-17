import type { Finding } from '@cloudforge/contracts';
import { compareUtf8 } from '../sources/tree-digest.js';
import { makeFinding } from './findings.js';

const MANIFEST_FILES = ['cloudforge.yaml', 'cloudforge.yml'] as const;
const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'] as const;

export type LayoutChoice =
  | { layout: 'manifest'; file: string; findings: Finding[]; capMedium: false }
  | { layout: 'compose'; file: string; findings: Finding[]; capMedium: boolean }
  | { layout: 'node-single'; findings: Finding[]; capMedium: false }
  | { layout: 'none'; findings: Finding[]; capMedium: false };

/**
 * Applies the layout precedence of REPO_INTELLIGENCE section 4 to the files at the project root.
 *
 * @see docs/specs/REPO_INTELLIGENCE.md#4-layout-precedence
 */
export function detectLayout(existence: ReadonlySet<string>): LayoutChoice {
  const manifests = MANIFEST_FILES.filter((f) => existence.has(f));
  const composes = COMPOSE_FILES.filter((f) => existence.has(f));
  const hasNodeSingle = existence.has('package.json') && existence.has('Dockerfile');

  if (manifests.length > 1) {
    return {
      layout: 'none',
      capMedium: false,
      findings: [
        makeFinding(
          'analysis.ambiguous_manifest',
          'error',
          'Both cloudforge.yaml and cloudforge.yml exist; keep only one.',
          { meta: { files: [...manifests] } },
        ),
      ],
    };
  }

  const manifest = manifests[0];
  if (manifest !== undefined) {
    const ignored = [...composes, ...(hasNodeSingle ? ['package.json', 'Dockerfile'] : [])].sort(compareUtf8);
    const findings =
      ignored.length > 0
        ? [
            makeFinding(
              'analysis.layout_files_ignored',
              'info',
              `The manifest takes precedence; ignored files: ${ignored.join(', ')}.`,
              { file: manifest, meta: { files: ignored } },
            ),
          ]
        : [];
    return { layout: 'manifest', file: manifest, findings, capMedium: false };
  }

  const compose = composes[0];
  if (compose !== undefined) {
    const many = composes.length > 1;
    return {
      layout: 'compose',
      file: compose,
      capMedium: many,
      findings: many
        ? [
            makeFinding(
              'analysis.multiple_compose_files',
              'warning',
              `Several compose files exist (${composes.join(', ')}); using ${compose}.`,
              { file: compose, meta: { files: [...composes] } },
            ),
          ]
        : [],
    };
  }

  if (hasNodeSingle) return { layout: 'node-single', findings: [], capMedium: false };

  return {
    layout: 'none',
    capMedium: false,
    findings: [
      makeFinding(
        'analysis.no_supported_layout',
        'error',
        'No supported layout found: expected cloudforge.yaml, a compose file, or package.json with a Dockerfile.',
      ),
    ],
  };
}
