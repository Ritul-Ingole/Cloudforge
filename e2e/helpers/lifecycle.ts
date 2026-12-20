import type { Api } from './api.js';
import { expectStatus, unique } from './api.js';

type Obj = Record<string, unknown>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls `read` until `done` holds (setup only: journeys wait on the UI instead). At most 60 s. */
export async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  what: string,
  ms = 60_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
}

/** The demo-notes spec of the M7 walking skeleton, on the given target. */
export function specYaml(name: string, target: string): string {
  return `apiVersion: cloudforge.dev/v1
kind: EnvironmentSpec
metadata:
  name: ${name}
spec:
  target: ${target}
  ttl:
    hours: 24
  planningProfile: minimal-cost
  components:
    - name: api
      type: container-service
      build:
        context: api
      port: 8080
      expose: internal
      healthCheck:
        path: /healthz
      env:
        DATABASE_URL:
          fromComponent:
            name: db
            output: connectionUrl
      dependsOn:
        - db
    - name: db
      type: postgres
      postgres:
        version: "17"
        database: notes
        user: notes
    - name: web
      type: container-service
      build:
        context: web
      port: 3000
      expose: public
      healthCheck:
        path: /
      env:
        API_URL:
          fromComponent:
            name: api
            output: internalUrl
      dependsOn:
        - api
`;
}

export async function notesProject(api: Api): Promise<{ id: string; repositoryId: string }> {
  const page = await api.get('{org}/projects?limit=100');
  const project = (page.body as { items: Obj[] }).items.find((p) => p.slug === 'notes');
  if (project === undefined) throw new Error('the seeded project "notes" is missing');
  return { id: project.id as string, repositoryId: project.repositoryId as string };
}

export async function createSpec(
  api: Api,
  projectId: string,
  target: string,
): Promise<{ id: string; name: string }> {
  const name = unique('e2e-spec');
  const reply = await api.send('POST', `{org}/projects/${projectId}/specs`, {
    name,
    contentYaml: specYaml(name, target),
  });
  expectStatus(reply, 201, 'create spec');
  return { id: ((reply.body as Obj).spec as Obj).id as string, name };
}

export async function createEnvironment(
  api: Api,
  target: string,
): Promise<{ id: string; name: string; projectId: string; specId: string }> {
  const project = await notesProject(api);
  const spec = await createSpec(api, project.id, target);
  const name = unique('e2e-env');
  const reply = await api.send('POST', '{org}/environments', {
    projectId: project.id,
    name,
    specId: spec.id,
    ref: { type: 'branch', name: 'main' },
  });
  expectStatus(reply, 201, 'create environment');
  return { id: (reply.body as Obj).id as string, name, projectId: project.id, specId: spec.id };
}

/** A plan of the environment, prepared and waiting for approval. */
export async function awaitingPlan(api: Api, envId: string): Promise<Obj> {
  const created = await api.send('POST', `{org}/environments/${envId}/plans`, { prepare: true });
  expectStatus(created, 201, 'create plan');
  const id = (created.body as Obj).id as string;
  return until(
    async () => (await api.get(`{org}/plans/${id}`)).body as Obj,
    (plan) => plan.status === 'awaiting_approval' || plan.status === 'rejected' || plan.status === 'failed',
    'the plan to be prepared',
  ).then((plan) => {
    if (plan.status !== 'awaiting_approval') throw new Error(`plan ended ${String(plan.status)}`);
    return plan;
  });
}

/** Approves with apply and returns the apply operation id. */
export async function approve(api: Api, plan: Obj): Promise<string> {
  const reply = await api.send('POST', `{org}/plans/${plan.id as string}/approvals`, {
    executionPlanDigest: (plan.executionPlan as Obj).executionPlanDigest,
    acknowledgedCostUsdPerHour: (plan.cost as Obj).hourlyUsd ?? '0',
    applyImmediately: true,
  });
  expectStatus(reply, 201, 'approve');
  return ((reply.body as Obj).operation as Obj).id as string;
}

export async function environmentStatus(api: Api, envId: string): Promise<string> {
  return ((await api.get(`{org}/environments/${envId}`)).body as Obj).status as string;
}

/** An environment on `target` that has been applied and is ready, with its plan and apply operation. */
export async function readyEnvironment(api: Api, target = 'sim') {
  const env = await createEnvironment(api, target);
  const plan = await awaitingPlan(api, env.id);
  const operationId = await approve(api, plan);
  await until(
    () => environmentStatus(api, env.id),
    (s) => s === 'ready',
    'the environment to be ready',
  );
  return { ...env, planId: plan.id as string, operationId };
}

/** Creates (or keeps) a simulated target with the given delays and faults. */
export async function ensureSimTarget(
  api: Api,
  name: string,
  config: {
    delays: { buildMs: number; planMs: number; applyMsPerResource: number; healthMs: number };
    faults: unknown[];
  },
): Promise<void> {
  const list = (await api.get('{org}/targets')).body as Obj[];
  const existing = list.find((t) => t.name === name);
  if (existing === undefined) {
    expectStatus(
      await api.send('POST', '{org}/targets', {
        name,
        kind: 'simulated',
        config: { kind: 'simulated', ...config },
      }),
      201,
      `create target ${name}`,
    );
    return;
  }
  const read = await api.get(`{org}/targets/${existing.id as string}`);
  const patched = await api.send(
    'PATCH',
    `{org}/targets/${existing.id as string}`,
    { config: { kind: 'simulated', ...config } },
    { 'If-Match': read.etag ?? '' },
  );
  expectStatus(patched, 200, `update target ${name}`);
}
