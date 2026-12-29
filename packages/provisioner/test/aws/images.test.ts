import { describe, expect, it } from 'vitest';
import { ImageRefError, assertEcrDigestRef } from '../../src/index.js';

const REPO = '123456789012.dkr.ecr.ap-south-1.amazonaws.com/cloudforge-env';
const DIGEST = 'a'.repeat(64);

describe('ECR image references', () => {
  it('accepts repository@sha256:<64 hex> in the configured repository', () => {
    expect(assertEcrDigestRef(`${REPO}@sha256:${DIGEST}`, REPO)).toBe(`${REPO}@sha256:${DIGEST}`);
  });

  it.each([
    ['a tag only', `${REPO}:latest`],
    ['a short digest', `${REPO}@sha256:abc`],
    ['an uppercase digest', `${REPO}@sha256:${'A'.repeat(64)}`],
  ])('refuses %s', (_label, ref) => {
    expect(() => assertEcrDigestRef(ref, REPO)).toThrow(ImageRefError);
  });

  it('refuses a digest in another repository', () => {
    expect(() => assertEcrDigestRef(`other.example/x@sha256:${DIGEST}`, REPO)).toThrow(
      /configured ECR repository/,
    );
  });
});
