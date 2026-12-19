import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EXECUTION_RULES } from '../../src/policy/execution-rules.js';
import { POLICY_RULESET_VERSION, SPEC_RULES, policyVersion } from '../../src/policy/registry.js';
import { PACK_DIR, documentedRuleIds } from './helpers.js';

const ids = SPEC_RULES.map((r) => r.id);
/** GitHub CI has no Instructions/ (git-ignored). Only the document comparison is skipped there. */
const hasPack = existsSync(PACK_DIR);

describe('T-POL-04: rule IDs in code', () => {
  it('T-POL-04: there are 15 rules with unique IDs starting with P-', () => {
    expect(ids).toHaveLength(15);
    expect(new Set(ids).size).toBe(15);
    expect(ids.every((id) => /^P-[A-Z-]+$/.test(id))).toBe(true);
  });

  it('T-POL-04: SPEC_RULES is sorted by ID (code-point order)', () => {
    expect(ids).toEqual([...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  });

  it('versions: ruleset 1.0.0 and policyVersion appends the org version', () => {
    expect(POLICY_RULESET_VERSION).toBe('1.0.0');
    expect(policyVersion(7)).toBe('1.0.0+org.7');
  });
});

describe('T-POL-04: rule IDs equal the documented IDs', () => {
  it.skipIf(!hasPack)(
    'T-POL-04: P- IDs in POLICY_AND_COST sections 3 and 6 equal SPEC_RULES (set equality)',
    () => {
      const documented = documentedRuleIds('P-');
      expect(documented.length, 'the parser found no P- IDs in the document').toBeGreaterThan(0);
      expect(new Set(documented).size, 'duplicate documented IDs').toBe(documented.length);
      expect([...documented].sort()).toEqual([...ids].sort());
    },
  );

  it.skipIf(!hasPack)('the document parser finds the 8 X- IDs of section 6', () => {
    expect(documentedRuleIds('X-')).toHaveLength(8);
  });

  it.skipIf(!hasPack)(
    'T-POL-04: X- IDs in POLICY_AND_COST section 6 equal EXECUTION_RULES (set equality)',
    () => {
      const documented = documentedRuleIds('X-');
      expect(new Set(documented).size, 'duplicate documented IDs').toBe(documented.length);
      expect([...documented].sort()).toEqual(EXECUTION_RULES.map((r) => r.id).sort());
    },
  );
});

describe('T-POL-04: execution rule IDs in code', () => {
  const xIds = EXECUTION_RULES.map((r) => r.id);
  it('T-POL-04: there are 8 rules with unique IDs starting with X-, sorted by ID (code-point order)', () => {
    expect(xIds).toHaveLength(8);
    expect(new Set(xIds).size).toBe(8);
    expect(xIds.every((id) => /^X-[A-Z-]+$/.test(id))).toBe(true);
    expect(xIds).toEqual([...xIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  });
});
