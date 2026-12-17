import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { naming, ownershipLabels, resourceName } from '../src/naming.js';

const id = '0193f6a2-0000-7000-8000-0000000000e1';
const short = createHash('sha256').update(id).digest('hex').slice(0, 6);

describe('naming', () => {
  it('builds cf-<name>-<6 hex of sha256(env id)>', () => {
    expect(naming({ id, name: 'notes-preview' })).toEqual({
      prefix: `cf-notes-preview-${short}`,
      envShort: short,
    });
  });

  it('cuts a 32-character environment name to 24 characters', () => {
    const name = 'abcdefghij-klmnopqrstuvwxyz-0123';
    expect(name).toHaveLength(32);
    const { prefix } = naming({ id, name });
    expect(prefix).toBe(`cf-abcdefghij-klmnopqrstuvw-${short}`);
    expect(prefix.length).toBeLessThanOrEqual(34);
  });

  it('removes a hyphen that ends up as the 24th character', () => {
    const name = 'abcdefghijklmnopqrstuvw-xyz'; // the 24th character is "-"
    expect(name[23]).toBe('-');
    expect(naming({ id, name }).prefix).toBe(`cf-abcdefghijklmnopqrstuvw-${short}`);
  });

  it('removes several trailing hyphens', () => {
    expect(naming({ id, name: `${'a'.repeat(22)}--bcd` }).prefix).toBe(`cf-${'a'.repeat(22)}-${short}`);
  });

  it('keeps the prefix within 34 characters and component names within 55 for the longest allowed names', () => {
    const { prefix } = naming({ id, name: 'a'.repeat(32) });
    expect(prefix).toHaveLength(34);
    expect(resourceName(prefix, 'c'.repeat(20))).toHaveLength(55);
  });

  it('is deterministic and depends on the environment id', () => {
    expect(naming({ id, name: 'x' })).toEqual(naming({ id, name: 'x' }));
    expect(naming({ id: `${id}0`, name: 'x' }).envShort).not.toBe(naming({ id, name: 'x' }).envShort);
  });
});

describe('ownershipLabels', () => {
  const ctx = { organizationId: 'org-1', environmentId: 'env-1', catalogVersion: '2026.12.1' };

  it('has the four environment-level keys', () => {
    expect(ownershipLabels(ctx)).toEqual({
      'cloudforge.catalog': '2026.12.1',
      'cloudforge.env': 'env-1',
      'cloudforge.managed': 'true',
      'cloudforge.org': 'org-1',
    });
  });

  it('adds the component for component-scoped resources', () => {
    expect(ownershipLabels(ctx, 'api')).toMatchObject({
      'cloudforge.component': 'api',
      'cloudforge.managed': 'true',
    });
    expect(Object.keys(ownershipLabels(ctx, 'api'))).toHaveLength(5);
  });
});
