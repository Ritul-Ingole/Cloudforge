import type { SessionDto, TargetDto } from '@cloudforge/contracts';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { SessionGate } from '../src/components/shell/session-gate';
import { OrgContext } from '../src/lib/org-context';
import { makeSession, renderWithApi } from './test-utils';
import type { Call, Reply } from './test-utils';

type Role = SessionDto['memberships'][number]['role'];
type Route = Reply | ((call: Call) => Reply | Promise<Reply>);

export const ORG = '0193f6a2-0000-7000-8000-0000000000a0';
export const ME = '0193f6a2-0000-7000-8000-000000000001';
export const uuid = (n: number) => `0193f6a2-0000-7000-8000-${String(n).padStart(12, '0')}`;
export const base = `/v1/orgs/${ORG}`;

/** Renders a settings component as `role` of the organization "acme" (Alice, user 1). */
export function renderAs(role: Role, ui: ReactElement, routes: Record<string, Route> = {}) {
  const session = makeSession([{ slug: 'acme', name: 'Acme Inc', role }]);
  return renderWithApi(
    <SessionGate mode="member">
      <OrgContext.Provider value={{ orgId: ORG, slug: 'acme', name: 'Acme Inc', role }}>
        {ui}
      </OrgContext.Provider>
    </SessionGate>,
    { 'GET /v1/session': { body: session }, ...routes },
  );
}

export function makeMember(n: number, name: string, role: Role, id = uuid(n)) {
  return {
    user: {
      id,
      displayName: name,
      githubLogin: null,
      email: `${name.toLowerCase()}@acme.test`,
      avatarUrl: null,
    },
    role,
    createdAt: '2027-01-01T10:00:00.000Z',
  };
}

export const MEMBERS = [
  makeMember(1, 'Alice', 'owner', ME),
  makeMember(2, 'Bob', 'admin'),
  makeMember(3, 'Carol', 'developer'),
  makeMember(4, 'Dave', 'viewer'),
];

export function awsConfig(over: Record<string, unknown> = {}) {
  return {
    kind: 'aws',
    accountId: '123456789012',
    region: 'ap-south-1',
    allowedRegions: ['ap-south-1'],
    provisionerRoleArn: 'arn:aws:iam::123456789012:role/p',
    executionRoleArn: 'arn:aws:iam::123456789012:role/e',
    codebuildProjectName: 'cf-build',
    clusterArn: 'arn:aws:ecs:ap-south-1:123456789012:cluster/cf',
    vpcId: 'vpc-0123456789abcdef0',
    subnetIds: ['subnet-0123456789abcdef0', 'subnet-0fedcba9876543210'],
    ecrRepositoryUri: '123456789012.dkr.ecr.ap-south-1.amazonaws.com/cf',
    stateBucket: 'cf-state-bucket',
    artifactsBucket: 'cf-artifacts-bucket',
    ssmPrefix: '/cloudforge',
    ingressCidrs: ['203.0.113.7/32'],
    allowPublicInternet: false,
    logRetentionDays: 3,
    maxConcurrentApplies: 1,
    ...over,
  };
}

export function makeTarget(
  n: number,
  name: string,
  kind: TargetDto['kind'],
  over: Partial<TargetDto> = {},
): TargetDto {
  const config =
    kind === 'aws'
      ? awsConfig()
      : kind === 'local_docker'
        ? { kind, maxConcurrentApplies: 2 }
        : {
            kind,
            delays: { buildMs: 200, planMs: 100, applyMsPerResource: 100, healthMs: 100 },
            faults: [{ point: 'apply', mode: 'fail', times: 1 }],
          };
  return {
    id: uuid(100 + n),
    name,
    kind,
    enabled: true,
    liveEnabled: false,
    config,
    configVersion: 1,
    availability: {
      status: kind === 'simulated' ? 'available' : 'unavailable',
      reason: kind === 'simulated' ? null : 'live AWS not enabled',
    },
    createdAt: '2027-01-01T10:00:00.000Z',
    updatedAt: '2027-01-01T10:00:00.000Z',
    ...over,
  } as TargetDto;
}

export { render };
