/**
 * Public development-only secrets from `.env.example` (SECRETS_ENCRYPTION_KEY, SESSION_SECRET,
 * API_KEY_PEPPER). `loadConfig` refuses them when NODE_ENV=production.
 *
 * @see docs/specs/CONFIGURATION.md#11-production-refusals
 */
export const DEV_PLACEHOLDER_SECRETS: readonly string[] = Object.freeze([
  'Y2xvdWRmb3JnZS1sb2NhbC1kZXYtc2VjcmV0cy1rZXk=',
  'Y2xvdWRmb3JnZS1sb2NhbC1kZXYtc2Vzc2lvbi1rZXk=',
  'Y2xvdWRmb3JnZS1sb2NhbC1kZXYtYXBpa2V5cGVwcHI=',
]);
