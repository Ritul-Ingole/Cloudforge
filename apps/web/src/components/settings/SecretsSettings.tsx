'use client';

import { SecretNameSchema } from '@cloudforge/contracts';
import type { SecretDto } from '@cloudforge/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { SyntheticEvent } from 'react';
import { useApi } from '../../lib/api';
import { qk } from '../../lib/query-keys';
import { useOrg } from '../../lib/org-context';
import { Button } from '../ui/button';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { Dialog, DialogContent } from '../ui/dialog';
import { EmptyState } from '../ui/empty-state';
import { Input } from '../ui/input';
import { Table, TableHead, Td, Th, Tr } from '../ui/Table';
import { Timestamp } from '../ui/timestamp';
import { useToast } from '../ui/toast';
import { MutationError, QueryBoundary } from './SectionState';

/**
 * Set or replace one secret. The value lives only in this component's state while the dialog is
 * open and is cleared as soon as the request settles; it is never put in a URL, query key, toast
 * or message. The dialog body is unmounted on close, which drops the state and the mutation.
 */
function SecretForm({ fixedName, onDone }: { fixedName: string | null; onDone: () => void }) {
  const org = useOrg();
  const api = useApi();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(fixedName ?? '');
  const [value, setValue] = useState('');
  const [attempted, setAttempted] = useState(false);
  const save = useMutation({
    gcTime: 0,
    mutationFn: (input: { name: string; value: string }) =>
      api.client.putSecret(org.orgId, input.name, input.value),
    onSuccess: async (_saved, input) => {
      await queryClient.invalidateQueries({ queryKey: qk.secrets(org.orgId) });
      toast.push(`Secret ${input.name} saved.`);
      onDone();
    },
    onSettled: () => {
      setValue('');
    },
  });

  const nameOk = SecretNameSchema.safeParse(name).success;
  const valueOk = value.length >= 1 && value.length <= 4096;

  function onSubmit(event: SyntheticEvent) {
    event.preventDefault();
    setAttempted(true);
    if (nameOk && valueOk) save.mutate({ name, value });
  }

  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <label htmlFor="secret-name">Name</label>
        {fixedName === null ? (
          <Input
            id="secret-name"
            value={name}
            autoComplete="off"
            aria-invalid={attempted && !nameOk}
            aria-describedby="secret-name-help"
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        ) : (
          <code id="secret-name" className="font-mono">
            {fixedName}
          </code>
        )}
        <p id="secret-name-help" className="text-sm text-text-muted">
          Lowercase letters, digits and hyphens, 2 to 63 characters, starting with a letter.
        </p>
        {attempted && !nameOk ? <p className="text-sm text-danger">This name is not allowed.</p> : null}
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="secret-value">Value</label>
        <Input
          id="secret-value"
          type="password"
          autoComplete="new-password"
          value={value}
          aria-invalid={attempted && !valueOk}
          aria-describedby="secret-value-help"
          onChange={(e) => {
            setValue(e.target.value);
          }}
        />
        <p id="secret-value-help" className="text-sm text-text-muted">
          Value is never displayed. It cannot be read back after you save it. 1 to 4096 characters.
        </p>
        {attempted && !valueOk ? (
          <p className="text-sm text-danger">Enter a value of 1 to 4096 characters.</p>
        ) : null}
      </div>
      <MutationError error={save.error} />
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : 'Save secret'}
        </Button>
      </div>
    </form>
  );
}

/** S-16 secrets: names only, write-only values. Needs `secrets.read_names` and `secrets.write`. */
export function SecretsSettings() {
  const org = useOrg();
  const api = useApi();
  const queryClient = useQueryClient();
  const toast = useToast();
  const query = useQuery({
    queryKey: qk.secrets(org.orgId),
    queryFn: () => api.client.listSecrets(org.orgId),
  });
  // `undefined`: closed, `null`: new secret, a name: replace that secret.
  const [editing, setEditing] = useState<string | null | undefined>(undefined);
  const [deleting, setDeleting] = useState<SecretDto | null>(null);
  const remove = useMutation({
    mutationFn: (name: string) => api.client.deleteSecret(org.orgId, name),
    onSuccess: async (_data, name) => {
      setDeleting(null);
      await queryClient.invalidateQueries({ queryKey: qk.secrets(org.orgId) });
      toast.push(`Secret ${name} deleted.`);
    },
  });
  return (
    <section aria-labelledby="secrets-heading" className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <h2 id="secrets-heading" className="text-xl font-semibold">
          Secrets
        </h2>
        <Button
          onClick={() => {
            setEditing(null);
          }}
        >
          Set secret
        </Button>
      </div>
      <p className="text-text-muted">Secret values are write-only. Only names are shown here.</p>
      <QueryBoundary query={query}>
        {(secrets) =>
          secrets.length === 0 ? (
            <EmptyState title="No secrets" description="Set a secret to use it as org:<name> in a spec." />
          ) : (
            <Table caption="Secrets">
              <TableHead>
                <Th>Name</Th>
                <Th>Updated</Th>
                <Th>Actions</Th>
              </TableHead>
              <tbody>
                {secrets.map((secret) => (
                  <Tr key={secret.name}>
                    <Td>
                      <code className="font-mono">{secret.name}</code>
                    </Td>
                    <Td>
                      <Timestamp value={secret.updatedAt} />
                    </Td>
                    <Td>
                      <div className="flex gap-2">
                        <Button
                          variant="secondary"
                          size="sm"
                          aria-label={`Replace ${secret.name}`}
                          onClick={() => {
                            setEditing(secret.name);
                          }}
                        >
                          Replace
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          aria-label={`Delete ${secret.name}`}
                          onClick={() => {
                            remove.reset();
                            setDeleting(secret);
                          }}
                        >
                          Delete
                        </Button>
                      </div>
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          )
        }
      </QueryBoundary>
      <Dialog
        open={editing !== undefined}
        onOpenChange={(open) => {
          if (!open) setEditing(undefined);
        }}
      >
        {editing === undefined ? null : (
          <DialogContent
            title={editing === null ? 'Set secret' : 'Replace secret'}
            description="Secret values are write-only and never shown again."
          >
            <div className="mt-3">
              <SecretForm
                fixedName={editing}
                onDone={() => {
                  setEditing(undefined);
                }}
              />
            </div>
          </DialogContent>
        )}
      </Dialog>
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title="Delete secret"
        description={`${deleting?.name ?? ''} will be deleted. Plans that still use it block the deletion.`}
        confirmLabel="Delete"
        busy={remove.isPending}
        error={<MutationError error={remove.error} />}
        onConfirm={() => {
          if (deleting !== null) remove.mutate(deleting.name);
        }}
      />
    </section>
  );
}
