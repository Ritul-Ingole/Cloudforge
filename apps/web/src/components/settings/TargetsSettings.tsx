'use client';

import type { TargetConfig, TargetDto, TargetKind } from '@cloudforge/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { SyntheticEvent } from 'react';
import { useApi } from '../../lib/api';
import { qk } from '../../lib/query-keys';
import { roleCan, useOrg } from '../../lib/org-context';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { Dialog, DialogContent } from '../ui/dialog';
import { EmptyState } from '../ui/empty-state';
import { Input } from '../ui/input';
import { Select } from '../ui/select';
import { Switch } from '../ui/Switch';
import { Table, TableHead, Td, Th, Tr } from '../ui/Table';
import { useToast } from '../ui/toast';
import { ConflictBanner, isVersionConflict, MutationError, QueryBoundary } from './SectionState';
import { TargetConfigFields, configFromDraft, draftFromConfig } from './TargetConfigForm';
import type { TargetDraft, TargetErrors } from './TargetConfigForm';

const NAME_PATTERN = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;
const etagOf = (target: TargetDto) => `"${String(target.configVersion)}"`;

function TargetForm({
  target,
  canCreateAws,
  onDone,
}: {
  target: TargetDto | null;
  canCreateAws: boolean;
  onDone: () => void;
}) {
  const org = useOrg();
  const api = useApi();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState('');
  const [kind, setKind] = useState<TargetKind>(target?.kind ?? 'simulated');
  const [draft, setDraft] = useState<TargetDraft>(() =>
    draftFromConfig(target?.kind ?? 'simulated', target?.config ?? null),
  );
  const [attempted, setAttempted] = useState(false);

  const parsed = configFromDraft(kind, draft, target?.config ?? null);
  const nameOk = target !== null || NAME_PATTERN.test(name);
  const errors: TargetErrors = attempted ? parsed.errors : {};

  const save = useMutation({
    mutationFn: (config: TargetConfig) =>
      target === null
        ? api.client.createTarget(org.orgId, { name, kind, config })
        : api.client.updateTarget(org.orgId, target.id, { config }, etagOf(target)),
    onSuccess: async (saved) => {
      await queryClient.invalidateQueries({ queryKey: qk.targets(org.orgId) });
      toast.push(target === null ? `Target ${saved.name} created.` : `Target ${saved.name} saved.`);
      onDone();
    },
  });

  function onSubmit(event: SyntheticEvent) {
    event.preventDefault();
    setAttempted(true);
    if (nameOk && parsed.config !== undefined) save.mutate(parsed.config);
  }

  return (
    <form onSubmit={onSubmit} noValidate className="flex max-h-[70vh] flex-col gap-3 overflow-y-auto pr-1">
      {target === null ? (
        <>
          <div className="flex flex-col gap-1">
            <label htmlFor="target-name">Name</label>
            <Input
              id="target-name"
              value={name}
              aria-invalid={attempted && !nameOk}
              aria-describedby="target-name-help"
              onChange={(e) => {
                setName(e.target.value);
              }}
            />
            <p id="target-name-help" className="text-sm text-text-muted">
              2 to 32 characters: lowercase letters, digits and hyphens, starting with a letter.
            </p>
            {attempted && !nameOk ? <p className="text-sm text-danger">This name is not allowed.</p> : null}
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="target-kind">Kind</label>
            <Select
              id="target-kind"
              value={kind}
              onChange={(e) => {
                const next = e.target.value as TargetKind;
                setKind(next);
                setDraft(draftFromConfig(next, null));
                setAttempted(false);
              }}
            >
              <option value="simulated">simulated</option>
              <option value="local_docker">local_docker</option>
              {canCreateAws ? <option value="aws">aws</option> : null}
            </Select>
          </div>
        </>
      ) : null}
      <TargetConfigFields
        kind={kind}
        draft={draft}
        errors={errors}
        onChange={(key, value) => {
          setDraft((current) => ({ ...current, [key]: value }));
        }}
      />
      {isVersionConflict(save.error) ? (
        <ConflictBanner
          onReload={() => {
            void queryClient.invalidateQueries({ queryKey: qk.targets(org.orgId) });
            onDone();
          }}
        />
      ) : (
        <MutationError error={save.error} />
      )}
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : target === null ? 'Create target' : 'Save target'}
        </Button>
      </div>
    </form>
  );
}

/** S-16 targets: the table, create/edit forms per kind, enable switch and the owner-only live switch. */
export function TargetsSettings() {
  const org = useOrg();
  const api = useApi();
  const queryClient = useQueryClient();
  const toast = useToast();
  const query = useQuery({
    queryKey: qk.targets(org.orgId),
    queryFn: () => api.client.listTargets(org.orgId),
  });
  const canManage = roleCan(org.role, 'targets.manage');
  const isOwner = org.role === 'owner';
  const [dialog, setDialog] = useState<{ target: TargetDto | null } | null>(null);
  const [confirmLive, setConfirmLive] = useState<TargetDto | null>(null);

  const toggle = useMutation({
    mutationFn: (input: { target: TargetDto; patch: { enabled?: boolean; liveEnabled?: boolean } }) =>
      api.client.updateTarget(org.orgId, input.target.id, input.patch, etagOf(input.target)),
    onSuccess: async (saved) => {
      setConfirmLive(null);
      await queryClient.invalidateQueries({ queryKey: qk.targets(org.orgId) });
      toast.push(`Target ${saved.name} updated.`);
    },
  });

  // An admin cannot touch an aws target at all (AUTHZ_MATRIX: targets.manage_aws is owner only).
  const editable = (target: TargetDto) => canManage && (target.kind !== 'aws' || isOwner);
  const reload = () => {
    toggle.reset();
    void queryClient.invalidateQueries({ queryKey: qk.targets(org.orgId) });
  };

  return (
    <section aria-labelledby="targets-heading" className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <h2 id="targets-heading" className="text-xl font-semibold">
          Targets
        </h2>
        {canManage ? (
          <Button
            onClick={() => {
              setDialog({ target: null });
            }}
          >
            Add target
          </Button>
        ) : null}
      </div>
      {confirmLive !== null ? null : isVersionConflict(toggle.error) ? (
        <ConflictBanner onReload={reload} />
      ) : (
        <MutationError error={toggle.error} />
      )}
      <QueryBoundary query={query}>
        {(targets) =>
          targets.length === 0 ? (
            <EmptyState title="No targets" description="A target is where environments are created." />
          ) : (
            <Table caption="Deployment targets">
              <TableHead>
                <Th>Name</Th>
                <Th>Kind</Th>
                <Th>Enabled</Th>
                <Th>Live</Th>
                <Th>Availability</Th>
                {canManage ? <Th>Actions</Th> : null}
              </TableHead>
              <tbody>
                {targets.map((target) => (
                  <Tr key={target.id}>
                    <Td>{target.name}</Td>
                    <Td>{target.kind}</Td>
                    <Td>
                      {editable(target) ? (
                        <Switch
                          label={<span className="sr-only">Enabled: {target.name}</span>}
                          checked={target.enabled}
                          disabled={toggle.isPending}
                          onCheckedChange={(checked) => {
                            toggle.mutate({ target, patch: { enabled: checked } });
                          }}
                        />
                      ) : (
                        <Badge>{target.enabled ? 'Enabled' : 'Disabled'}</Badge>
                      )}
                    </Td>
                    <Td>
                      {target.kind !== 'aws' ? (
                        '—'
                      ) : isOwner ? (
                        <Switch
                          label={<span className="sr-only">Live provisioning: {target.name}</span>}
                          checked={target.liveEnabled}
                          disabled={toggle.isPending}
                          onCheckedChange={(checked) => {
                            if (checked) {
                              toggle.reset();
                              setConfirmLive(target);
                            } else {
                              toggle.mutate({ target, patch: { liveEnabled: false } });
                            }
                          }}
                        />
                      ) : (
                        <Badge>{target.liveEnabled ? 'On' : 'Off'}</Badge>
                      )}
                    </Td>
                    <Td>
                      <Badge
                        variant={
                          target.availability.status === 'available'
                            ? 'success'
                            : target.availability.status === 'unavailable'
                              ? 'warning'
                              : 'info'
                        }
                      >
                        {target.availability.status}
                      </Badge>
                      {target.availability.reason === null ? null : (
                        <span className="ml-2 text-sm text-text-muted">{target.availability.reason}</span>
                      )}
                    </Td>
                    {canManage ? (
                      <Td>
                        {editable(target) ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            aria-label={`Edit ${target.name}`}
                            onClick={() => {
                              setDialog({ target });
                            }}
                          >
                            Edit
                          </Button>
                        ) : (
                          <span className="text-sm text-text-muted">Owner only</span>
                        )}
                      </Td>
                    ) : null}
                  </Tr>
                ))}
              </tbody>
            </Table>
          )
        }
      </QueryBoundary>
      {isOwner ? (
        <p className="text-sm text-text-muted">
          Live provisioning only sets a database flag in CloudForge. Live AWS actions still need an approved
          owner record and the worker&apos;s live guard.
        </p>
      ) : null}
      <Dialog
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
      >
        {dialog === null ? null : (
          <DialogContent
            title={dialog.target === null ? 'Add target' : `Edit ${dialog.target.name}`}
            description="Settings for where environments are created."
          >
            <div className="mt-3">
              <TargetForm
                target={dialog.target}
                canCreateAws={isOwner}
                onDone={() => {
                  setDialog(null);
                }}
              />
            </div>
          </DialogContent>
        )}
      </Dialog>
      <ConfirmDialog
        open={confirmLive !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmLive(null);
        }}
        title="Enable live provisioning"
        description="This only sets a database flag in CloudForge. Live AWS actions still need an approved owner record and the worker's live guard."
        confirmLabel="Enable live provisioning"
        destructive={false}
        busy={toggle.isPending}
        requireText={{
          label: 'Type the AWS account ID to confirm',
          value: confirmLive?.config.kind === 'aws' ? confirmLive.config.accountId : '',
        }}
        error={
          isVersionConflict(toggle.error) ? (
            <ConflictBanner onReload={reload} />
          ) : (
            <MutationError error={toggle.error} />
          )
        }
        onConfirm={() => {
          if (confirmLive !== null) toggle.mutate({ target: confirmLive, patch: { liveEnabled: true } });
        }}
      />
    </section>
  );
}
