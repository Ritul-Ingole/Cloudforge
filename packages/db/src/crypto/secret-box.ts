import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { AppError } from '@cloudforge/core';

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + IV_BYTES + TAG_BYTES;

/**
 * AES-256-GCM sealing for secrets stored in the database. The sealed layout is
 * `version(1) ‖ iv(12) ‖ tag(16) ‖ ciphertext`, with a fresh random IV for every `seal`.
 * One box serves one key version: `open` rejects a value sealed under another version.
 * Failures throw `INTERNAL` and never include the plaintext.
 *
 * @see docs/security/SECURITY_RULES.md#2-product-security-baseline-code-rules
 */
export function createSecretBox(
  key: Buffer,
  version: number,
): { seal(plain: string): Buffer; open(sealed: Buffer): string } {
  if (key.length !== KEY_BYTES) throw new AppError('INTERNAL', 'Secret box key must be 32 bytes');
  if (!Number.isInteger(version) || version < 1 || version > 255) {
    throw new AppError('INTERNAL', 'Secret box key version must be an integer from 1 to 255');
  }
  return {
    seal(plain: string): Buffer {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
      const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      return Buffer.concat([Buffer.from([version]), iv, cipher.getAuthTag(), ciphertext]);
    },
    open(sealed: Buffer): string {
      if (sealed.length < HEADER_BYTES || sealed[0] !== version) {
        throw new AppError('INTERNAL', 'Unable to open sealed value');
      }
      try {
        const iv = sealed.subarray(1, 1 + IV_BYTES);
        const tag = sealed.subarray(1 + IV_BYTES, HEADER_BYTES);
        const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
        decipher.setAuthTag(tag);
        const plain = Buffer.concat([decipher.update(sealed.subarray(HEADER_BYTES)), decipher.final()]);
        return plain.toString('utf8');
      } catch {
        throw new AppError('INTERNAL', 'Unable to open sealed value');
      }
    },
  };
}
