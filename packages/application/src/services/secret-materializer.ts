import type { TargetKind } from '@cloudforge/contracts';
import { AppError, randomToken } from '@cloudforge/core';
import type { Db } from '@cloudforge/db';

/** The values the apply needs, keyed by `secretKey`. The `ssm` form arrives with the aws adapter (CF-084). */
export type SecretMaterial =
  { kind: 'values'; values: Record<string, string> } | { kind: 'ssm'; arns: Record<string, string> };

export type SecretMaterializer = {
  /**
   * Loads or creates the secrets of an environment, in the worker only. Org secrets are decrypted
   * (`scopeKey` `org`). Generated secrets are created once per environment (`scopeKey` = environment ID,
   * `randomToken(32)`) and read back on a retry. The caller must register every returned value for masking.
   */
  materialize(input: {
    organizationId: string;
    environmentId: string;
    refs: { secretKey: string; kind: 'org' | 'generated'; name: string }[];
    targetKind: TargetKind;
  }): Promise<SecretMaterial>;
};

type Box = { seal(plain: string): Buffer; open(sealed: Buffer): string };

/**
 * @see docs/architecture/ARCHITECTURE.md#7-secrets-paths
 */
export function createSecretMaterializer(deps: { db: Db; box: Box; keyVersion: number }): SecretMaterializer {
  const { db, box, keyVersion } = deps;
  return {
    async materialize(input) {
      if (input.targetKind === 'aws') {
        throw new AppError('INTERNAL', 'Secrets for aws targets are written to SSM by CF-084.');
      }
      const org = db.forOrg(input.organizationId);
      const values: Record<string, string> = {};
      for (const ref of [...input.refs].sort((a, b) => (a.secretKey < b.secretKey ? -1 : 1))) {
        const scopeKey = ref.kind === 'org' ? 'org' : input.environmentId;
        let row = await org.secrets.get(scopeKey, ref.name);
        if (row === null && ref.kind === 'org') {
          throw new AppError('NOT_FOUND', `The organization secret "${ref.name}" does not exist.`);
        }
        if (row === null) {
          // The environment mutex allows one apply at a time, so one writer creates it. Read it back so the
          // stored value always wins.
          await org.secrets.upsert({
            scopeKey,
            name: ref.name,
            ciphertext: new Uint8Array(box.seal(randomToken(32))),
            keyVersion,
          });
          row = await org.secrets.get(scopeKey, ref.name);
        }
        if (row === null) throw new AppError('INTERNAL', 'A generated secret could not be stored.');
        values[ref.secretKey] = box.open(Buffer.from(row.ciphertext));
      }
      return { kind: 'values', values };
    },
  };
}
