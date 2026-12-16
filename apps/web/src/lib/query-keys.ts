/** TanStack Query keys (FRONTEND.md section 4). Later tasks add the keys for their screens. */
export const qk = {
  meta: ['meta'] as const,
  session: ['session'] as const,
  org: (orgId: string) => ['org', orgId] as const,
  environments: (orgId: string, filters: object) => ['org', orgId, 'environments', filters] as const,
  environment: (orgId: string, envId: string) => ['org', orgId, 'environment', envId] as const,
  plans: (orgId: string, envId: string) => ['org', orgId, 'environment', envId, 'plans'] as const,
  plan: (orgId: string, planId: string) => ['org', orgId, 'plan', planId] as const,
  operation: (orgId: string, opId: string) => ['org', orgId, 'operation', opId] as const,
  operationLogs: (orgId: string, opId: string) => ['org', orgId, 'operation', opId, 'logs'] as const,
  projects: (orgId: string) => ['org', orgId, 'projects'] as const,
  project: (orgId: string, projectId: string) => ['org', orgId, 'project', projectId] as const,
};
