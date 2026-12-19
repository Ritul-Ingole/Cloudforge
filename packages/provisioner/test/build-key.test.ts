import { sha256Hex } from '@cloudforge/core';
import { describe, expect, it } from 'vitest';
import { computeBuildKey } from '../src/index.js';

const base = {
  targetId: 't1',
  repositoryId: 'r1',
  commitSha: 'a'.repeat(40),
  component: 'api',
  buildConfigDigest: 'b'.repeat(64),
};

describe('T-BLD-03: computeBuildKey', () => {
  it('T-BLD-03: is sha256 of the five values joined with |, as in BUILD_MODEL', () => {
    expect(computeBuildKey(base)).toBe(sha256Hex(`t1|r1|${'a'.repeat(40)}|api|${'b'.repeat(64)}`));
    expect(computeBuildKey(base)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('T-BLD-03: every input changes the key', () => {
    const keys = new Set([
      computeBuildKey(base),
      computeBuildKey({ ...base, targetId: 't2' }),
      computeBuildKey({ ...base, repositoryId: 'r2' }),
      computeBuildKey({ ...base, commitSha: 'c'.repeat(40) }),
      computeBuildKey({ ...base, component: 'web' }),
      computeBuildKey({ ...base, buildConfigDigest: 'd'.repeat(64) }),
    ]);
    expect(keys.size).toBe(6);
  });
});
