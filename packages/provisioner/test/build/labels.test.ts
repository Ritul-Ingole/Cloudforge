import { describe, expect, it } from 'vitest';
import { BuildError, imageLabels } from '../../src/index.js';
import { BUILD_KEY, COMMIT, ENV, ORG } from './helpers.js';

describe('T-BLD-02 image labels', () => {
  it('T-BLD-02 returns the six ownership labels for an image', () => {
    expect(
      imageLabels({
        organizationId: ORG,
        environmentId: ENV,
        component: 'api',
        buildKey: BUILD_KEY,
        commitSha: COMMIT,
      }),
    ).toEqual({
      'cloudforge.managed': 'true',
      'cloudforge.org': ORG,
      'cloudforge.env': ENV,
      'cloudforge.component': 'api',
      'cloudforge.build-key': BUILD_KEY,
      'cloudforge.commit': COMMIT,
    });
  });

  it('T-BLD-02 refuses a label value with a newline, a carriage return or a control character', () => {
    for (const value of ['a\nb', 'a\rb', 'a\u0000b', 'a\tb']) {
      expect(() =>
        imageLabels({
          organizationId: value,
          environmentId: ENV,
          component: 'api',
          buildKey: BUILD_KEY,
          commitSha: COMMIT,
        }),
      ).toThrow(BuildError);
    }
  });

  it('T-BLD-02 refuses a label value longer than 1024 characters', () => {
    expect(() =>
      imageLabels({
        organizationId: 'x'.repeat(1025),
        environmentId: ENV,
        component: 'api',
        buildKey: BUILD_KEY,
        commitSha: COMMIT,
      }),
    ).toThrow(BuildError);
  });
});
