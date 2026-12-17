import { AppError } from '@cloudforge/core';
import type { TargetKind } from '@cloudforge/contracts';
import type { NormalizedComponent } from '@cloudforge/spec';

/** Key of the generated Postgres password of a component (stored as an environment-scoped secret). */
export const generatedPasswordKey = (component: string): string => `env:pg-${component}-password`;

/**
 * The value a `fromComponent` reference resolves to. Plain values go into the module `environment`;
 * secret values (the Postgres password and connection URL) are returned as a secret key only.
 * A `connectionUrl` is composed per consumer at apply time, so its key is
 * `env:conn-<consumer component>-<env var>` and `consumer` is required for it.
 *
 * @see docs/specs/COMPILER.md#72-connection-values
 */
export function connectionValue(
  targetKind: TargetKind,
  component: NormalizedComponent,
  output: string,
  consumer?: { component: string; envVar: string },
): { plain: string } | { secretKey: string } {
  // On aws all containers share one task, so they reach each other on localhost.
  const host = targetKind === 'aws' ? 'localhost' : component.name;
  if (component.type === 'container-service') {
    if (output === 'internalUrl') return { plain: `http://${host}:${String(component.port)}` };
  } else if (component.postgres !== null) {
    switch (output) {
      case 'host':
        return { plain: host };
      case 'port':
        return { plain: '5432' };
      case 'database':
        return { plain: component.postgres.database };
      case 'user':
        return { plain: component.postgres.user };
      case 'password':
        return { secretKey: generatedPasswordKey(component.name) };
      case 'connectionUrl':
        if (consumer === undefined) {
          throw new AppError('INTERNAL', 'connectionValue: connectionUrl needs a consumer');
        }
        return { secretKey: `env:conn-${consumer.component}-${consumer.envVar}` };
    }
  }
  throw new AppError('INTERNAL', `connectionValue: ${component.type} has no output "${output}"`);
}
