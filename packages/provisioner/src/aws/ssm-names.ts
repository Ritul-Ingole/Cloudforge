/**
 * SSM parameter name of a secret for one environment: `/cloudforge/<environmentId>/<key>`, where the `:` of
 * the secret key becomes `/` (`env:DB_PASSWORD` gives `.../env/DB_PASSWORD`). The name is the only part of
 * a secret that the generated configuration contains; the value is written to SSM by the worker, never here.
 *
 * @see docs/operations/AWS_ARCHITECTURE.md
 */

const ENVIRONMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SECRET_KEY = /^(?:org|env):[A-Za-z][A-Za-z0-9_-]{0,127}$/;

export class SsmNameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsmNameError';
  }
}

export function ssmParameterName(environmentId: string, secretKey: string): string {
  if (!ENVIRONMENT_ID.test(environmentId)) throw new SsmNameError('environment id is not a UUID');
  if (!SECRET_KEY.test(secretKey)) throw new SsmNameError('secret key does not match its pattern');
  return `/cloudforge/${environmentId}/${secretKey.replace(':', '/')}`;
}
