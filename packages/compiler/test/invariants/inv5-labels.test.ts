import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MODULE_CATALOG } from '../../src/catalog/catalog.js';
import { compile } from '../../src/compile.js';
import type { Candidate } from '../../src/document.js';
import { arbFlavor, arbNormalizedSpec, assertRuns } from '../arbitraries.js';
import { goldenInput } from '../fixtures/contexts.js';
import { fixtureSpec } from '../stages/helpers.js';

/** INV-5: every resource that supports labels belongs to an instance whose labels or tags carry them. */
function labelProblems(ir: Candidate['ir']): string[] {
  const problems: string[] = [];
  const required = (component?: string) => ({
    'cloudforge.managed': 'true',
    'cloudforge.org': '0193f6a2-0000-7000-8000-000000000001',
    'cloudforge.env': '0193f6a2-0000-7000-8000-0000000000e1',
    'cloudforge.catalog': MODULE_CATALOG.version,
    ...(component === undefined ? {} : { 'cloudforge.component': component }),
  });
  for (const r of ir.resources) {
    const created = MODULE_CATALOG.modules
      .find((m) => m.id === r.moduleId)
      ?.creates.find((c) => `module.${r.moduleInstance}.${c.type}.${c.name}` === r.address);
    if (created?.supportsLabels !== true) continue;
    const instance = ir.moduleInstances.find((i) => i.instance === r.moduleInstance);
    if (instance === undefined) {
      problems.push(`${r.address}: no module instance`);
      continue;
    }
    if (ir.target.kind === 'simulated') {
      for (const [k, v] of Object.entries(required()))
        if (ir.labels[k] !== v) problems.push(`${r.address}: ir.labels ${k}`);
      if (r.component !== null && instance.component !== r.component)
        problems.push(`${r.address}: component`);
      continue;
    }
    const labels = (instance.inputs['labels'] ?? instance.inputs['tags']) as
      Record<string, string> | undefined;
    for (const [k, v] of Object.entries(required(r.component ?? undefined))) {
      if (labels?.[k] !== v) problems.push(`${r.address}: label ${k}`);
    }
  }
  return problems;
}

describe('INV-5: ownership labels', () => {
  it('every label-capable resource carries all ownership labels in every built candidate (fixed seed, 200 runs)', () => {
    let checked = 0;
    assertRuns(
      fc.property(
        arbFlavor.chain((f) => arbNormalizedSpec(f)),
        (spec) => {
          const result = compile(goldenInput(spec));
          if (!result.ok) return false;
          return [result.document.selected, ...result.document.alternatives].every((c) => {
            checked += c.ir.resources.length;
            return labelProblems(c.ir).length === 0;
          });
        },
      ),
      200,
    );
    expect(checked).toBeGreaterThan(500);
  });

  it('the check detects a missing label (positive control)', () => {
    const spec = goldenInput(fixtureSpec('notes-local.yaml'));
    const result = compile(spec);
    if (!result.ok) throw new Error('compile failed');
    const ir = structuredClone(result.document.selected.ir);
    const container = ir.moduleInstances.find((i) => i.component !== null);
    if (container === undefined) throw new Error('no component instance');
    delete (container.inputs['labels'] as Record<string, string>)['cloudforge.env'];
    expect(labelProblems(ir).length).toBeGreaterThan(0);
  });
});
