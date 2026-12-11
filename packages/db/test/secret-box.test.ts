import { randomBytes } from 'node:crypto';
import { isAppError } from '@cloudforge/core';
import { describe, expect, it } from 'vitest';
import { createSecretBox } from '../src/crypto/secret-box.js';

const KEY = Buffer.alloc(32, 7);
const PLAIN = 'postgres-password-Ünïcode-🔑';

function box(version = 1, key: Buffer = KEY) {
  return createSecretBox(key, version);
}

function expectInternal(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(isAppError(caught) && caught.code === 'INTERNAL').toBe(true);
}

describe('createSecretBox', () => {
  it('round-trips text, including empty and non-ASCII', () => {
    for (const text of ['', 'a', PLAIN, 'x'.repeat(10_000)]) {
      expect(box().open(box().seal(text))).toBe(text);
    }
  });

  it('seals as version(1) || iv(12) || tag(16) || ciphertext', () => {
    const sealed = box(3).seal('hello');
    expect(sealed[0]).toBe(3);
    expect(sealed.length).toBe(1 + 12 + 16 + Buffer.byteLength('hello'));
    expect(sealed.subarray(29).toString('utf8')).not.toContain('hello');
  });

  it('uses a fresh IV for every seal of the same plaintext', () => {
    const ivs = new Set<string>();
    const ciphertexts = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const sealed = box().seal(PLAIN);
      ivs.add(sealed.subarray(1, 13).toString('hex'));
      ciphertexts.add(sealed.subarray(29).toString('hex'));
    }
    expect(ivs.size).toBe(50);
    expect(ciphertexts.size).toBe(50);
  });

  it.each([
    ['version byte', 0],
    ['iv', 5],
    ['tag', 20],
    ['ciphertext', 30],
  ])('detects a changed %s', (_name, index) => {
    const sealed = box().seal(PLAIN);
    sealed[index] = (sealed[index] ?? 0) ^ 0x01;
    expectInternal(() => box().open(sealed));
  });

  it('rejects truncated and empty input', () => {
    const sealed = box().seal(PLAIN);
    expectInternal(() => box().open(sealed.subarray(0, sealed.length - 1)));
    expectInternal(() => box().open(sealed.subarray(0, 28)));
    expectInternal(() => box().open(Buffer.alloc(0)));
  });

  it('rejects a value sealed with another key or another key version', () => {
    const sealed = box().seal(PLAIN);
    expectInternal(() => box(1, Buffer.alloc(32, 8)).open(sealed));
    expectInternal(() => box(2).open(sealed));
  });

  it('never puts the plaintext in an error message', () => {
    const sealed = box().seal(PLAIN);
    sealed[40] = (sealed[40] ?? 0) ^ 0xff;
    let message = '';
    try {
      box().open(sealed);
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).not.toBe('');
    expect(message).not.toContain('postgres');
  });

  it('refuses a key that is not 32 bytes and a version outside 1 to 255', () => {
    expectInternal(() => createSecretBox(randomBytes(16), 1));
    expectInternal(() => createSecretBox(randomBytes(33), 1));
    for (const version of [0, 256, -1, 1.5, Number.NaN]) {
      expectInternal(() => createSecretBox(KEY, version));
    }
  });
});
