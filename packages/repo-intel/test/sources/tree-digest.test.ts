import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { computeTreeDigest } from '../../src/index.js';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

/** The formula from REPO_INTELLIGENCE section 3, written out with node:crypto only. */
function expected(files: { path: string; sha256: string }[]): string {
  const h = createHash('sha256');
  for (const f of files) h.update(Buffer.from(`${f.path}\0${f.sha256}\n`, 'utf8'));
  return h.digest('hex');
}

describe('computeTreeDigest', () => {
  const a = { path: 'a.txt', sha256: sha('aa') };
  const b = { path: 'dir/b.txt', sha256: sha('bb') };

  it('matches the formula (known-answer vector)', () => {
    expect(computeTreeDigest([a, b])).toBe(expected([a, b]));
    expect(computeTreeDigest([a, b])).toBe(sha(`a.txt\0${sha('aa')}\ndir/b.txt\0${sha('bb')}\n`));
  });

  it('does not depend on input order', () => {
    expect(computeTreeDigest([b, a])).toBe(computeTreeDigest([a, b]));
  });

  it('changes when one byte of content changes', () => {
    expect(computeTreeDigest([a, { ...b, sha256: sha('bc') }])).not.toBe(computeTreeDigest([a, b]));
  });

  it('changes when a path changes', () => {
    expect(computeTreeDigest([a, { ...b, path: 'dir/c.txt' }])).not.toBe(computeTreeDigest([a, b]));
  });

  it('orders by UTF-8 bytes, not UTF-16 code units', () => {
    const emoji = { path: '\u{1F600}', sha256: sha('1') }; // UTF-16 D83D DE00, UTF-8 F0 9F 98 80
    const wide = { path: '\uFF5E', sha256: sha('2') }; // UTF-16 FF5E, UTF-8 EF BD 9E
    // UTF-16 order puts the emoji first; UTF-8 byte order puts the wide tilde first.
    expect([emoji.path, wide.path].sort()).toEqual([emoji.path, wide.path]);
    expect(Buffer.compare(Buffer.from(wide.path), Buffer.from(emoji.path))).toBeLessThan(0);

    const utf8Order = expected([wide, emoji]);
    expect(computeTreeDigest([emoji, wide])).toBe(utf8Order);
    expect(computeTreeDigest([wide, emoji])).toBe(utf8Order);
    expect(utf8Order).not.toBe(expected([emoji, wide]));
  });
});
