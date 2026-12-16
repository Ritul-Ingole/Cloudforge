'use client';

import { DEFAULT_ORG_POLICY, OrgPolicySettingsSchema, TARGET_KINDS } from '@cloudforge/contracts';
import type { OrgPolicySettings, TargetKind } from '@cloudforge/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { ReactNode, SyntheticEvent } from 'react';
import { useApi } from '../../lib/api';
import { qk } from '../../lib/query-keys';
import { roleCan, useOrg } from '../../lib/org-context';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/Checkbox';
import { Input } from '../ui/input';
import { KeyValueList } from '../ui/KeyValueList';
import { Select } from '../ui/select';
import { Switch } from '../ui/Switch';
import { Textarea } from '../ui/Textarea';
import { useToast } from '../ui/toast';
import { ConflictBanner, isVersionConflict, MutationError, QueryBoundary } from './SectionState';

type Draft = {
  allowedTargetKinds: TargetKind[];
  allowedRegions: string;
  maxTtlHours: string;
  maxLifetimeHours: string;
  maxExtensionsPerEnvironment: string;
  maxComponentSize: 'xs' | 's' | 'm';
  allowedImages: string;
  maxHourlyCostUsd: string;
  maxTotalCostUsd: string;
  failOnUnknownCost: boolean;
  quotaSimulated: string;
  quotaLocalDocker: string;
  quotaAws: string;
  developersCanApproveLocalTargets: boolean;
  requireSeparateApprover: boolean;
  aiEnabled: boolean;
  aiRequestsPerHour: string;
  aiTokensPerDay: string;
};

const lines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '');
const num = (text: string) => (text.trim() === '' ? Number.NaN : Number(text));

function toDraft(s: OrgPolicySettings): Draft {
  return {
    allowedTargetKinds: s.allowedTargetKinds,
    allowedRegions: s.allowedRegions.join('\n'),
    maxTtlHours: String(s.maxTtlHours),
    maxLifetimeHours: String(s.maxLifetimeHours),
    maxExtensionsPerEnvironment: String(s.maxExtensionsPerEnvironment),
    maxComponentSize: s.maxComponentSize,
    allowedImages: s.allowedImages.join('\n'),
    maxHourlyCostUsd: s.maxHourlyCostUsd,
    maxTotalCostUsd: s.maxTotalCostUsd,
    failOnUnknownCost: s.failOnUnknownCost,
    quotaSimulated: String(s.quotas.maxActiveEnvironments.simulated),
    quotaLocalDocker: String(s.quotas.maxActiveEnvironments.local_docker),
    quotaAws: String(s.quotas.maxActiveEnvironments.aws),
    developersCanApproveLocalTargets: s.developersCanApproveLocalTargets,
    requireSeparateApprover: s.requireSeparateApprover,
    aiEnabled: s.ai.enabled,
    aiRequestsPerHour: String(s.ai.requestsPerHour),
    aiTokensPerDay: String(s.ai.tokensPerDay),
  };
}

const ERROR_KEYS: Record<string, keyof Draft> = {
  'quotas.maxActiveEnvironments.simulated': 'quotaSimulated',
  'quotas.maxActiveEnvironments.local_docker': 'quotaLocalDocker',
  'quotas.maxActiveEnvironments.aws': 'quotaAws',
  'ai.enabled': 'aiEnabled',
  'ai.requestsPerHour': 'aiRequestsPerHour',
  'ai.tokensPerDay': 'aiTokensPerDay',
};

function parseDraft(d: Draft): {
  settings?: OrgPolicySettings;
  errors: Partial<Record<keyof Draft, string>>;
} {
  const result = OrgPolicySettingsSchema.safeParse({
    allowedTargetKinds: d.allowedTargetKinds,
    allowedRegions: lines(d.allowedRegions),
    maxTtlHours: num(d.maxTtlHours),
    maxLifetimeHours: num(d.maxLifetimeHours),
    maxExtensionsPerEnvironment: num(d.maxExtensionsPerEnvironment),
    maxComponentSize: d.maxComponentSize,
    allowedImages: lines(d.allowedImages),
    maxHourlyCostUsd: d.maxHourlyCostUsd.trim(),
    maxTotalCostUsd: d.maxTotalCostUsd.trim(),
    failOnUnknownCost: d.failOnUnknownCost,
    quotas: {
      maxActiveEnvironments: {
        simulated: num(d.quotaSimulated),
        local_docker: num(d.quotaLocalDocker),
        aws: num(d.quotaAws),
      },
    },
    developersCanApproveLocalTargets: d.developersCanApproveLocalTargets,
    requireSeparateApprover: d.requireSeparateApprover,
    ai: {
      enabled: d.aiEnabled,
      requestsPerHour: num(d.aiRequestsPerHour),
      tokensPerDay: num(d.aiTokensPerDay),
    },
  });
  if (result.success) return { settings: result.data, errors: {} };
  const errors: Partial<Record<keyof Draft, string>> = {};
  for (const issue of result.error.issues) {
    const path = issue.path.filter((p): p is string => typeof p === 'string').join('.');
    const key = ERROR_KEYS[path] ?? (path as keyof Draft);
    errors[key] ??= 'This value is not allowed. Check the range in the help text.';
  }
  return { errors };
}

function Field({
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
      {error === undefined ? null : <p className="text-sm text-danger">{error}</p>}
    </div>
  );
}

const D = DEFAULT_ORG_POLICY;

function PolicyForm({ etag, settings, orgId }: { etag: string; settings: OrgPolicySettings; orgId: string }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState<Draft>(() => toDraft(settings));
  const [attempted, setAttempted] = useState(false);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft((current) => ({ ...current, [key]: value }));
  };
  const parsed = parseDraft(draft);
  const err = (key: keyof Draft) => (attempted ? parsed.errors[key] : undefined);

  const save = useMutation({
    mutationFn: (next: OrgPolicySettings) => api.client.updateOrgPolicy(orgId, next, etag),
    onSuccess: (saved) => {
      queryClient.setQueryData(qk.policy(orgId), saved);
      toast.push('Policy saved.');
    },
  });

  function onSubmit(event: SyntheticEvent) {
    event.preventDefault();
    setAttempted(true);
    if (parsed.settings !== undefined) save.mutate(parsed.settings);
  }

  const text = (
    key:
      | 'maxTtlHours'
      | 'maxLifetimeHours'
      | 'maxExtensionsPerEnvironment'
      | 'quotaSimulated'
      | 'quotaLocalDocker'
      | 'quotaAws'
      | 'aiRequestsPerHour'
      | 'aiTokensPerDay'
      | 'maxHourlyCostUsd'
      | 'maxTotalCostUsd',
    label: string,
    help: string,
  ) => (
    <Field id={`policy-${key}`} label={label} help={help} error={err(key)}>
      <Input
        id={`policy-${key}`}
        inputMode="decimal"
        value={draft[key]}
        aria-invalid={err(key) !== undefined}
        aria-describedby={`policy-${key}-help`}
        onChange={(e) => {
          set(key, e.target.value);
        }}
      />
    </Field>
  );

  return (
    <form onSubmit={onSubmit} noValidate className="flex max-w-2xl flex-col gap-5">
      {isVersionConflict(save.error) ? (
        <ConflictBanner
          onReload={() => {
            save.reset();
            void queryClient.invalidateQueries({ queryKey: qk.policy(orgId) });
          }}
        />
      ) : (
        <MutationError error={save.error} />
      )}
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1">Allowed target kinds</legend>
        {TARGET_KINDS.map((kind) => (
          <Checkbox
            key={kind}
            label={kind}
            checked={draft.allowedTargetKinds.includes(kind)}
            onCheckedChange={(checked) => {
              set(
                'allowedTargetKinds',
                checked
                  ? [...draft.allowedTargetKinds, kind]
                  : draft.allowedTargetKinds.filter((k) => k !== kind),
              );
            }}
          />
        ))}
        <p className="text-sm text-text-muted">Default: {D.allowedTargetKinds.join(', ')}.</p>
        {err('allowedTargetKinds') === undefined ? null : (
          <p className="text-sm text-danger">{err('allowedTargetKinds')}</p>
        )}
      </fieldset>
      <Field
        id="policy-allowedRegions"
        label="Allowed regions"
        help={`One per line. Default: ${D.allowedRegions.join(', ')}.`}
        error={err('allowedRegions')}
      >
        <Textarea
          id="policy-allowedRegions"
          value={draft.allowedRegions}
          aria-describedby="policy-allowedRegions-help"
          onChange={(e) => {
            set('allowedRegions', e.target.value);
          }}
        />
      </Field>
      {text('maxTtlHours', 'Maximum TTL (hours)', `1 to 168. Default: ${String(D.maxTtlHours)}.`)}
      {text(
        'maxLifetimeHours',
        'Maximum lifetime (hours)',
        `1 to 336, including extensions. Default: ${String(D.maxLifetimeHours)}.`,
      )}
      {text(
        'maxExtensionsPerEnvironment',
        'Maximum extensions per environment',
        `0 to 10. Default: ${String(D.maxExtensionsPerEnvironment)}.`,
      )}
      <Field
        id="policy-maxComponentSize"
        label="Maximum component size"
        help={`Default: ${D.maxComponentSize}.`}
        error={err('maxComponentSize')}
      >
        <Select
          id="policy-maxComponentSize"
          value={draft.maxComponentSize}
          aria-describedby="policy-maxComponentSize-help"
          onChange={(e) => {
            set('maxComponentSize', e.target.value as Draft['maxComponentSize']);
          }}
        >
          {['xs', 's', 'm'].map((size) => (
            <option key={size} value={size}>
              {size}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        id="policy-allowedImages"
        label="Allowed images"
        help="Exact image references, one per line. Default: none."
        error={err('allowedImages')}
      >
        <Textarea
          id="policy-allowedImages"
          value={draft.allowedImages}
          aria-describedby="policy-allowedImages-help"
          onChange={(e) => {
            set('allowedImages', e.target.value);
          }}
        />
      </Field>
      {text(
        'maxHourlyCostUsd',
        'Maximum hourly cost (USD)',
        `A decimal number. Default: ${D.maxHourlyCostUsd}.`,
      )}
      {text(
        'maxTotalCostUsd',
        'Maximum total cost (USD)',
        `A decimal number. Default: ${D.maxTotalCostUsd}.`,
      )}
      <div className="flex flex-col gap-1">
        <Switch
          label="Fail on unknown cost"
          checked={draft.failOnUnknownCost}
          onCheckedChange={(v) => {
            set('failOnUnknownCost', v);
          }}
        />
        <p className="text-sm text-text-muted">Default: {D.failOnUnknownCost ? 'on' : 'off'}.</p>
      </div>
      <fieldset className="flex flex-col gap-3">
        <legend className="mb-1">Active environment quotas</legend>
        {text('quotaSimulated', 'Simulated', `Default: ${String(D.quotas.maxActiveEnvironments.simulated)}.`)}
        {text(
          'quotaLocalDocker',
          'Local Docker',
          `Default: ${String(D.quotas.maxActiveEnvironments.local_docker)}.`,
        )}
        {text('quotaAws', 'AWS', `Default: ${String(D.quotas.maxActiveEnvironments.aws)}.`)}
      </fieldset>
      <div className="flex flex-col gap-1">
        <Switch
          label="Developers can approve plans for local targets"
          checked={draft.developersCanApproveLocalTargets}
          onCheckedChange={(v) => {
            set('developersCanApproveLocalTargets', v);
          }}
        />
        <p className="text-sm text-text-muted">
          Default: {D.developersCanApproveLocalTargets ? 'on' : 'off'}.
        </p>
      </div>
      <div className="flex flex-col gap-1">
        <Switch
          label="Require a separate approver"
          checked={draft.requireSeparateApprover}
          onCheckedChange={(v) => {
            set('requireSeparateApprover', v);
          }}
        />
        <p className="text-sm text-text-muted">Default: {D.requireSeparateApprover ? 'on' : 'off'}.</p>
      </div>
      <fieldset className="flex flex-col gap-3">
        <legend className="mb-1">AI assistance</legend>
        <div className="flex flex-col gap-1">
          <Switch
            label="AI enabled"
            checked={draft.aiEnabled}
            onCheckedChange={(v) => {
              set('aiEnabled', v);
            }}
          />
          <p className="text-sm text-text-muted">Default: {D.ai.enabled ? 'on' : 'off'}.</p>
        </div>
        {text('aiRequestsPerHour', 'AI requests per hour', `Default: ${String(D.ai.requestsPerHour)}.`)}
        {text('aiTokensPerDay', 'AI tokens per day', `Default: ${String(D.ai.tokensPerDay)}.`)}
      </fieldset>
      <div>
        <Button type="submit" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : 'Save policy'}
        </Button>
      </div>
    </form>
  );
}

function PolicySummary({ settings }: { settings: OrgPolicySettings }) {
  const yes = (v: boolean) => (v ? 'Yes' : 'No');
  return (
    <KeyValueList
      items={[
        { label: 'Allowed target kinds', value: settings.allowedTargetKinds.join(', ') || 'None' },
        { label: 'Allowed regions', value: settings.allowedRegions.join(', ') || 'None' },
        { label: 'Maximum TTL (hours)', value: settings.maxTtlHours },
        { label: 'Maximum lifetime (hours)', value: settings.maxLifetimeHours },
        { label: 'Maximum extensions per environment', value: settings.maxExtensionsPerEnvironment },
        { label: 'Maximum component size', value: settings.maxComponentSize },
        { label: 'Allowed images', value: settings.allowedImages.join(', ') || 'None' },
        { label: 'Maximum hourly cost (USD)', value: settings.maxHourlyCostUsd },
        { label: 'Maximum total cost (USD)', value: settings.maxTotalCostUsd },
        { label: 'Fail on unknown cost', value: yes(settings.failOnUnknownCost) },
        { label: 'Quota: simulated', value: settings.quotas.maxActiveEnvironments.simulated },
        { label: 'Quota: local Docker', value: settings.quotas.maxActiveEnvironments.local_docker },
        { label: 'Quota: AWS', value: settings.quotas.maxActiveEnvironments.aws },
        {
          label: 'Developers can approve local plans',
          value: yes(settings.developersCanApproveLocalTargets),
        },
        { label: 'Require a separate approver', value: yes(settings.requireSeparateApprover) },
        { label: 'AI enabled', value: yes(settings.ai.enabled) },
        { label: 'AI requests per hour', value: settings.ai.requestsPerHour },
        { label: 'AI tokens per day', value: settings.ai.tokensPerDay },
      ]}
    />
  );
}

/** S-16 policy: every setting with its default as help text; saving sends `If-Match`. */
export function PolicySettings() {
  const org = useOrg();
  const api = useApi();
  const query = useQuery({
    queryKey: qk.policy(org.orgId),
    queryFn: () => api.client.getOrgPolicy(org.orgId),
  });
  const editable = roleCan(org.role, 'policy.update');
  return (
    <section aria-labelledby="policy-heading" className="flex flex-col gap-4">
      <h2 id="policy-heading" className="text-xl font-semibold">
        Policy
      </h2>
      <QueryBoundary query={query}>
        {({ policy, etag }) =>
          editable ? (
            <PolicyForm key={etag} etag={etag} settings={policy.settings} orgId={org.orgId} />
          ) : (
            <PolicySummary settings={policy.settings} />
          )
        }
      </QueryBoundary>
    </section>
  );
}
