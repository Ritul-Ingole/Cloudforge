'use client';

import type { ApiKeyDto, ApiKeyScope } from '@cloudforge/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { SyntheticEvent } from 'react';
import { useApi } from '../../lib/api';
import { qk } from '../../lib/query-keys';
import { useOrg } from '../../lib/org-context';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/Checkbox';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { Dialog, DialogContent } from '../ui/dialog';
import { EmptyState } from '../ui/empty-state';
import { Input } from '../ui/input';
import { Table, TableHead, Td, Th, Tr } from '../ui/Table';
import { Timestamp } from '../ui/timestamp';
import { useToast } from '../ui/toast';
import { MutationError, QueryBoundary } from './SectionState';
import { OneTimeSecret } from './OneTimeSecret';

const SCOPES: { id: ApiKeyScope; help: string }[] = [
  { id: 'read', help: 'Read organization data' },
  { id: 'environments:write', help: 'Create and change environments' },
  { id: 'plans:approve-local', help: 'Approve plans for local targets' },
  { id: 'webhooks:manage', help: 'Manage webhook subscriptions' },
];

function CreateKeyForm({ onDone }: { onDone: () => void }) {
  const org = useOrg();
  const api = useApi();
  const toast = useToast();
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<ApiKeyScope[]>(['read']);
  const [days, setDays] = useState('');
  const [attempted, setAttempted] = useState(false);
  // gcTime 0: the key secret leaves the mutation cache as soon as this form unmounts.
  const create = useMutation({
    gcTime: 0,
    mutationFn: () =>
      api.client.createApiKey(org.orgId, {
        name: name.trim(),
        scopes,
        ...(days === '' ? {} : { expiresInDays: Number(days) }),
      }),
    onSuccess: () => {
      toast.push('API key created.');
    },
  });

  const nameOk = name.trim().length >= 1 && name.trim().length <= 100;
  const daysOk = days === '' || (Number.isInteger(Number(days)) && Number(days) >= 1 && Number(days) <= 365);
  const scopesOk = scopes.length >= 1;

  function onSubmit(event: SyntheticEvent) {
    event.preventDefault();
    setAttempted(true);
    if (nameOk && daysOk && scopesOk) create.mutate();
  }

  if (create.data !== undefined) {
    return (
      <div className="flex flex-col gap-3">
        <OneTimeSecret label="API key" value={create.data.secret} notice="This key is shown only once." />
        <div className="flex justify-end">
          <Button onClick={onDone}>Done</Button>
        </div>
      </div>
    );
  }
  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <label htmlFor="key-name">Name</label>
        <Input
          id="key-name"
          value={name}
          maxLength={100}
          aria-invalid={attempted && !nameOk}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
        {attempted && !nameOk ? (
          <p className="text-sm text-danger">Enter a name of 1 to 100 characters.</p>
        ) : null}
      </div>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1">Scopes</legend>
        {SCOPES.map((scope) => (
          <Checkbox
            key={scope.id}
            label={
              <>
                <code className="font-mono">{scope.id}</code>{' '}
                <span className="text-text-muted">{scope.help}</span>
              </>
            }
            checked={scopes.includes(scope.id)}
            onCheckedChange={(checked) => {
              setScopes((current) =>
                checked ? [...current, scope.id] : current.filter((s) => s !== scope.id),
              );
            }}
          />
        ))}
        {attempted && !scopesOk ? <p className="text-sm text-danger">Choose at least one scope.</p> : null}
      </fieldset>
      <div className="flex flex-col gap-1">
        <label htmlFor="key-days">Expires after (days, optional)</label>
        <Input
          id="key-days"
          inputMode="numeric"
          value={days}
          aria-invalid={attempted && !daysOk}
          onChange={(e) => {
            setDays(e.target.value);
          }}
        />
        {attempted && !daysOk ? (
          <p className="text-sm text-danger">Enter a whole number from 1 to 365.</p>
        ) : null}
      </div>
      <MutationError error={create.error} />
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={create.isPending}>
          {create.isPending ? 'Creating…' : 'Create API key'}
        </Button>
      </div>
    </form>
  );
}

function CreateKeyDialog() {
  const org = useOrg();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const close = () => {
    setOpen(false);
    void queryClient.invalidateQueries({ queryKey: qk.apiKeys(org.orgId) });
  };
  return (
    <>
      <Button
        onClick={() => {
          setOpen(true);
        }}
      >
        Create API key
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (next) setOpen(true);
          else close();
        }}
      >
        {open ? (
          <DialogContent
            title="Create API key"
            description="Create a key for scripts and CI. It is shown once."
          >
            <div className="mt-3">
              <CreateKeyForm onDone={close} />
            </div>
          </DialogContent>
        ) : null}
      </Dialog>
    </>
  );
}

function keyStatus(key: ApiKeyDto): string {
  if (key.revokedAt !== null) return 'Revoked';
  if (key.expiresAt !== null && new Date(key.expiresAt).getTime() < Date.now()) return 'Expired';
  return 'Active';
}

/** S-16 api-keys: list, create (secret shown once) and revoke. Needs `api_keys.manage`. */
export function ApiKeysSettings() {
  const org = useOrg();
  const api = useApi();
  const queryClient = useQueryClient();
  const toast = useToast();
  const query = useQuery({
    queryKey: qk.apiKeys(org.orgId),
    queryFn: () => api.client.listApiKeys(org.orgId),
  });
  const [revoking, setRevoking] = useState<ApiKeyDto | null>(null);
  const revoke = useMutation({
    mutationFn: (id: string) => api.client.revokeApiKey(org.orgId, id),
    onSuccess: async () => {
      setRevoking(null);
      await queryClient.invalidateQueries({ queryKey: qk.apiKeys(org.orgId) });
      toast.push('API key revoked.');
    },
  });
  return (
    <section aria-labelledby="keys-heading" className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <h2 id="keys-heading" className="text-xl font-semibold">
          API keys
        </h2>
        <CreateKeyDialog />
      </div>
      <QueryBoundary query={query}>
        {(keys) =>
          keys.length === 0 ? (
            <EmptyState title="No API keys" description="Create a key to call the API from scripts and CI." />
          ) : (
            <>
              <Table caption="API keys">
                <TableHead>
                  <Th>Name</Th>
                  <Th>Key</Th>
                  <Th>Scopes</Th>
                  <Th>Created</Th>
                  <Th>Last used</Th>
                  <Th>Status</Th>
                  <Th>Actions</Th>
                </TableHead>
                <tbody>
                  {keys.map((key) => (
                    <Tr key={key.id}>
                      <Td>{key.name}</Td>
                      <Td>
                        <code className="font-mono">{key.keyPrefix}</code>
                      </Td>
                      <Td>
                        <div className="flex flex-wrap gap-1">
                          {key.scopes.map((scope) => (
                            <Badge key={scope}>{scope}</Badge>
                          ))}
                        </div>
                      </Td>
                      <Td>
                        <Timestamp value={key.createdAt} />
                      </Td>
                      <Td>{key.lastUsedAt === null ? 'Never' : <Timestamp value={key.lastUsedAt} />}</Td>
                      <Td>{keyStatus(key)}</Td>
                      <Td>
                        {key.revokedAt === null ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            aria-label={`Revoke ${key.name}`}
                            onClick={() => {
                              revoke.reset();
                              setRevoking(key);
                            }}
                          >
                            Revoke
                          </Button>
                        ) : null}
                      </Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
              <ConfirmDialog
                open={revoking !== null}
                onOpenChange={(open) => {
                  if (!open) setRevoking(null);
                }}
                title="Revoke API key"
                description={`Anything using “${revoking?.name ?? ''}” will stop working immediately.`}
                confirmLabel="Revoke"
                busy={revoke.isPending}
                error={<MutationError error={revoke.error} />}
                onConfirm={() => {
                  if (revoking !== null) revoke.mutate(revoking.id);
                }}
              />
            </>
          )
        }
      </QueryBoundary>
    </section>
  );
}
