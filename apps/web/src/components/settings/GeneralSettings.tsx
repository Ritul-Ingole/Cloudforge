'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { SyntheticEvent } from 'react';
import { useApi } from '../../lib/api';
import { qk } from '../../lib/query-keys';
import { roleCan, useOrg } from '../../lib/org-context';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { KeyValueList } from '../ui/KeyValueList';
import { useToast } from '../ui/toast';
import { MutationError, QueryBoundary } from './SectionState';

function NameForm({ orgId, initial, editable }: { orgId: string; initial: string; editable: boolean }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(initial);
  const save = useMutation({
    mutationFn: (value: string) => api.client.updateOrganization(orgId, { name: value }),
    onSuccess: async (org) => {
      queryClient.setQueryData(qk.organization(orgId), org);
      await queryClient.invalidateQueries({ queryKey: qk.session });
      toast.push('Organization name saved.');
    },
  });
  const trimmed = name.trim();
  const valid = trimmed.length >= 1 && trimmed.length <= 100;

  if (!editable) return null;
  function onSubmit(event: SyntheticEvent) {
    event.preventDefault();
    if (valid) save.mutate(trimmed);
  }
  return (
    <form onSubmit={onSubmit} className="flex max-w-md flex-col gap-3">
      <div className="flex flex-col gap-1">
        <label htmlFor="org-name">Organization name</label>
        <Input
          id="org-name"
          value={name}
          maxLength={100}
          aria-invalid={!valid}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
        {valid ? null : <p className="text-sm text-danger">Enter a name of 1 to 100 characters.</p>}
      </div>
      <MutationError error={save.error} />
      <div>
        <Button type="submit" disabled={!valid || trimmed === initial || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </form>
  );
}

/** S-16 general: the name (editable with `org.update`) and the read-only slug. */
export function GeneralSettings() {
  const org = useOrg();
  const api = useApi();
  const query = useQuery({
    queryKey: qk.organization(org.orgId),
    queryFn: () => api.client.getOrganization(org.orgId),
  });
  const editable = roleCan(org.role, 'org.update');
  return (
    <section aria-labelledby="general-heading" className="flex flex-col gap-4">
      <h2 id="general-heading" className="text-xl font-semibold">
        General
      </h2>
      <QueryBoundary query={query}>
        {(data) => (
          <>
            <KeyValueList
              items={[
                ...(editable ? [] : [{ label: 'Name', value: data.name }]),
                { label: 'Slug', value: <code className="font-mono">{data.slug}</code> },
                { label: 'Your role', value: org.role },
              ]}
            />
            <NameForm key={data.name} orgId={org.orgId} initial={data.name} editable={editable} />
          </>
        )}
      </QueryBoundary>
    </section>
  );
}
