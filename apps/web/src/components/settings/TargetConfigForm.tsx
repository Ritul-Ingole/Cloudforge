'use client';

import { TargetConfigSchema } from '@cloudforge/contracts';
import type { TargetConfig, TargetKind } from '@cloudforge/contracts';
import type { ReactNode } from 'react';
import { Checkbox } from '../ui/Checkbox';
import { Input } from '../ui/input';
import { Select } from '../ui/select';
import { Textarea } from '../ui/Textarea';

/** Form state: every value is text; line lists are one entry per line. */
export type TargetDraft = Record<string, string>;
export type TargetErrors = Record<string, string>;

type FieldSpec = { key: string; label: string; help: string; type: 'text' | 'number' | 'lines' };

const SIMULATED_FIELDS: FieldSpec[] = [
  { key: 'buildMs', label: 'Build delay (ms)', help: 'Simulated build time. Default 200.', type: 'number' },
  { key: 'planMs', label: 'Plan delay (ms)', help: 'Simulated plan time. Default 100.', type: 'number' },
  { key: 'applyMsPerResource', label: 'Apply delay per resource (ms)', help: 'Default 100.', type: 'number' },
  { key: 'healthMs', label: 'Health check delay (ms)', help: 'Default 100.', type: 'number' },
];

const AWS_FIELDS: FieldSpec[] = [
  { key: 'accountId', label: 'AWS account ID', help: '12 digits.', type: 'text' },
  {
    key: 'allowedRegions',
    label: 'Allowed regions',
    help: 'One per line. Must be allowed by this deployment.',
    type: 'lines',
  },
  {
    key: 'provisionerRoleArn',
    label: 'Provisioner role ARN',
    help: 'arn:aws:iam::<account>:role/<name>',
    type: 'text',
  },
  {
    key: 'executionRoleArn',
    label: 'Execution role ARN',
    help: 'arn:aws:iam::<account>:role/<name>',
    type: 'text',
  },
  {
    key: 'codebuildProjectName',
    label: 'CodeBuild project name',
    help: 'Letters, digits, dots, hyphens, underscores.',
    type: 'text',
  },
  {
    key: 'clusterArn',
    label: 'ECS cluster ARN',
    help: 'arn:aws:ecs:<region>:<account>:cluster/<name>',
    type: 'text',
  },
  { key: 'vpcId', label: 'VPC ID', help: 'For example vpc-0123456789abcdef0.', type: 'text' },
  { key: 'subnetIds', label: 'Public subnet IDs', help: 'Exactly two, one per line.', type: 'lines' },
  {
    key: 'ecrRepositoryUri',
    label: 'ECR repository URI',
    help: 'The registry address for built images.',
    type: 'text',
  },
  { key: 'stateBucket', label: 'State bucket', help: 'S3 bucket name for Terraform state.', type: 'text' },
  {
    key: 'artifactsBucket',
    label: 'Artifacts bucket',
    help: 'S3 bucket name for build artifacts.',
    type: 'text',
  },
  {
    key: 'ingressCidrs',
    label: 'Ingress CIDRs',
    help: 'One per line. A /32 address is recommended.',
    type: 'lines',
  },
];

export function fieldKeys(kind: TargetKind): string[] {
  const specs = kind === 'simulated' ? SIMULATED_FIELDS : kind === 'aws' ? AWS_FIELDS : [];
  const extra =
    kind === 'local_docker'
      ? ['maxConcurrentApplies']
      : kind === 'aws'
        ? ['allowPublicInternet', 'logRetentionDays']
        : [];
  return [...specs.map((s) => s.key), ...extra];
}

const lines = (text: string | undefined) =>
  (text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '');
const num = (text: string | undefined) =>
  text === undefined || text.trim() === '' ? Number.NaN : Number(text);

/** The starting form values: the stored config when editing, the documented defaults when creating. */
export function draftFromConfig(kind: TargetKind, config: TargetConfig | null): TargetDraft {
  if (kind === 'simulated') {
    const c = config?.kind === 'simulated' ? config : TargetConfigSchema.parse({ kind: 'simulated' });
    if (c.kind !== 'simulated') return {};
    return {
      buildMs: String(c.delays.buildMs),
      planMs: String(c.delays.planMs),
      applyMsPerResource: String(c.delays.applyMsPerResource),
      healthMs: String(c.delays.healthMs),
    };
  }
  if (kind === 'local_docker') {
    return {
      maxConcurrentApplies: config?.kind === 'local_docker' ? String(config.maxConcurrentApplies) : '2',
    };
  }
  const c = config?.kind === 'aws' ? config : null;
  return {
    accountId: c?.accountId ?? '',
    allowedRegions: (c?.allowedRegions ?? ['ap-south-1']).join('\n'),
    provisionerRoleArn: c?.provisionerRoleArn ?? '',
    executionRoleArn: c?.executionRoleArn ?? '',
    codebuildProjectName: c?.codebuildProjectName ?? '',
    clusterArn: c?.clusterArn ?? '',
    vpcId: c?.vpcId ?? '',
    subnetIds: (c?.subnetIds ?? []).join('\n'),
    ecrRepositoryUri: c?.ecrRepositoryUri ?? '',
    stateBucket: c?.stateBucket ?? '',
    artifactsBucket: c?.artifactsBucket ?? '',
    ingressCidrs: (c?.ingressCidrs ?? []).join('\n'),
    allowPublicInternet: String(c?.allowPublicInternet ?? false),
    logRetentionDays: String(c?.logRetentionDays ?? 3),
  };
}

/**
 * Builds and validates the config with the shared `TargetConfigSchema`. Simulator faults are never
 * edited here: an existing target keeps its faults, a new one starts with none.
 */
export function configFromDraft(
  kind: TargetKind,
  draft: TargetDraft,
  existing: TargetConfig | null,
): { config?: TargetConfig; errors: TargetErrors } {
  let candidate: unknown;
  if (kind === 'simulated') {
    candidate = {
      kind,
      delays: {
        buildMs: num(draft['buildMs']),
        planMs: num(draft['planMs']),
        applyMsPerResource: num(draft['applyMsPerResource']),
        healthMs: num(draft['healthMs']),
      },
      faults: existing?.kind === 'simulated' ? existing.faults : [],
    };
  } else if (kind === 'local_docker') {
    candidate = { kind, maxConcurrentApplies: num(draft['maxConcurrentApplies']) };
  } else {
    candidate = {
      kind,
      accountId: (draft['accountId'] ?? '').trim(),
      region: 'ap-south-1',
      allowedRegions: lines(draft['allowedRegions']),
      provisionerRoleArn: (draft['provisionerRoleArn'] ?? '').trim(),
      executionRoleArn: (draft['executionRoleArn'] ?? '').trim(),
      codebuildProjectName: (draft['codebuildProjectName'] ?? '').trim(),
      clusterArn: (draft['clusterArn'] ?? '').trim(),
      vpcId: (draft['vpcId'] ?? '').trim(),
      subnetIds: lines(draft['subnetIds']),
      ecrRepositoryUri: (draft['ecrRepositoryUri'] ?? '').trim(),
      stateBucket: (draft['stateBucket'] ?? '').trim(),
      artifactsBucket: (draft['artifactsBucket'] ?? '').trim(),
      ssmPrefix: '/cloudforge',
      ingressCidrs: lines(draft['ingressCidrs']),
      allowPublicInternet: draft['allowPublicInternet'] === 'true',
      logRetentionDays: num(draft['logRetentionDays']),
      maxConcurrentApplies: 1,
    };
  }
  const result = TargetConfigSchema.safeParse(candidate);
  if (result.success) return { config: result.data, errors: {} };
  const known = new Set(fieldKeys(kind));
  const errors: TargetErrors = {};
  for (const issue of result.error.issues) {
    const path = issue.path.filter((p): p is string => typeof p === 'string');
    const key = [...path].reverse().find((p) => known.has(p)) ?? path[0] ?? 'form';
    const message =
      key === 'ingressCidrs' && issue.message.includes('0.0.0.0/0')
        ? '0.0.0.0/0 needs "Allow public internet" to be on.'
        : 'This value is not valid. Check the help text.';
    errors[key] ??= message;
  }
  return { errors };
}

function Row({
  id,
  label,
  help,
  error,
  children,
}: {
  id: string;
  label: string;
  help: string;
  error?: string | undefined;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id}>{label}</label>
      {children}
      <p id={`${id}-help`} className="text-sm text-text-muted">
        {help}
      </p>
      {error === undefined ? null : (
        <p id={`${id}-error`} className="text-sm text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/** The fields of one target kind with inline validation messages. */
export function TargetConfigFields({
  kind,
  draft,
  onChange,
  errors,
}: {
  kind: TargetKind;
  draft: TargetDraft;
  onChange: (key: string, value: string) => void;
  errors: TargetErrors;
}) {
  const specs = kind === 'simulated' ? SIMULATED_FIELDS : kind === 'aws' ? AWS_FIELDS : [];
  return (
    <div className="flex flex-col gap-3">
      {kind === 'local_docker' ? (
        <Row
          id="target-maxConcurrentApplies"
          label="Maximum concurrent applies"
          help="1 to 4. Default 2."
          error={errors['maxConcurrentApplies']}
        >
          <Input
            id="target-maxConcurrentApplies"
            inputMode="numeric"
            value={draft['maxConcurrentApplies'] ?? ''}
            aria-invalid={errors['maxConcurrentApplies'] !== undefined}
            aria-describedby="target-maxConcurrentApplies-help"
            onChange={(e) => {
              onChange('maxConcurrentApplies', e.target.value);
            }}
          />
        </Row>
      ) : null}
      {specs.map((spec) => {
        const id = `target-${spec.key}`;
        const error = errors[spec.key];
        const common = {
          id,
          value: draft[spec.key] ?? '',
          'aria-invalid': error !== undefined,
          'aria-describedby': error === undefined ? `${id}-help` : `${id}-help ${id}-error`,
        };
        return (
          <Row key={spec.key} id={id} label={spec.label} help={spec.help} error={error}>
            {spec.type === 'lines' ? (
              <Textarea
                {...common}
                onChange={(e) => {
                  onChange(spec.key, e.target.value);
                }}
              />
            ) : (
              <Input
                {...common}
                {...(spec.type === 'number' ? { inputMode: 'numeric' as const } : {})}
                onChange={(e) => {
                  onChange(spec.key, e.target.value);
                }}
              />
            )}
          </Row>
        );
      })}
      {kind === 'aws' ? (
        <>
          <Checkbox
            label="Allow public internet (needed for 0.0.0.0/0)"
            checked={draft['allowPublicInternet'] === 'true'}
            onCheckedChange={(checked) => {
              onChange('allowPublicInternet', String(checked));
            }}
          />
          <Row
            id="target-logRetentionDays"
            label="Log retention (days)"
            help="1, 3, 5 or 7. Default 3."
            error={errors['logRetentionDays']}
          >
            <Select
              id="target-logRetentionDays"
              value={draft['logRetentionDays'] ?? '3'}
              aria-describedby="target-logRetentionDays-help"
              onChange={(e) => {
                onChange('logRetentionDays', e.target.value);
              }}
            >
              {[1, 3, 5, 7].map((d) => (
                <option key={d} value={String(d)}>
                  {d}
                </option>
              ))}
            </Select>
          </Row>
          <p className="text-sm text-text-muted">
            Region is fixed to ap-south-1, the SSM prefix to /cloudforge and concurrent applies to 1.
          </p>
        </>
      ) : null}
    </div>
  );
}
