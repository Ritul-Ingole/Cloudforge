'use client';

import type { InvitationDto, MemberDto } from '@cloudforge/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { SyntheticEvent } from 'react';
import { useApi } from '../../lib/api';
import { qk } from '../../lib/query-keys';
import { roleCan, useOrg } from '../../lib/org-context';
import { useSession } from '../shell/session-gate';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { Dialog, DialogContent } from '../ui/dialog';
import { EmptyState } from '../ui/empty-state';
import { Select } from '../ui/select';
import { Table, TableHead, Td, Th, Tr } from '../ui/Table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/Tabs';
import { Timestamp } from '../ui/timestamp';
import { useToast } from '../ui/toast';
import { MutationError, QueryBoundary } from './SectionState';
import { OneTimeSecret } from './OneTimeSecret';

type Role = MemberDto['role'];
const ALL_ROLES: Role[] = ['owner', 'admin', 'developer', 'viewer'];

/** Roles the signed-in user may hand out: admins never grant `owner` (AUTHZ_MATRIX note c1). */
function grantableRoles(viewerRole: Role): Role[] {
  return viewerRole === 'owner' ? ALL_ROLES : ALL_ROLES.filter((r) => r !== 'owner');
}

function MembersTable() {
  const org = useOrg();
  const api = useApi();
  const session = useSession();
  const router = useRouter();
  const queryClient = useQueryClient();
  const toast = useToast();
  const canManage = roleCan(org.role, 'members.manage');
  const query = useQuery({
    queryKey: qk.members(org.orgId),
    queryFn: () => api.client.listMembers(org.orgId),
  });
  const [rowErrors, setRowErrors] = useState<Record<string, unknown>>({});
  const [removing, setRemoving] = useState<MemberDto | null>(null);

  const changeRole = useMutation({
    mutationFn: (input: { userId: string; role: Role }) =>
      api.client.updateMemberRole(org.orgId, input.userId, { role: input.role }),
    onMutate: (input) => {
      setRowErrors((current) => ({ ...current, [input.userId]: null }));
    },
    onSuccess: async (member) => {
      await queryClient.invalidateQueries({ queryKey: qk.members(org.orgId) });
      toast.push(`${member.user.displayName} is now ${member.role}.`);
    },
    onError: (error, input) => {
      setRowErrors((current) => ({ ...current, [input.userId]: error }));
    },
  });

  const remove = useMutation({
    mutationFn: (userId: string) => api.client.removeMember(org.orgId, userId),
    onSuccess: async (_data, userId) => {
      const wasSelf = userId === session.user.id;
      setRemoving(null);
      await queryClient.invalidateQueries({ queryKey: qk.members(org.orgId) });
      if (wasSelf) {
        await queryClient.invalidateQueries({ queryKey: qk.session });
        toast.push('You left the organization.');
        router.replace('/');
      } else {
        toast.push('Member removed.');
      }
    },
  });

  return (
    <QueryBoundary query={query}>
      {(members) =>
        members.length === 0 ? (
          <EmptyState title="No members" />
        ) : (
          <>
            <Table caption="Members">
              <TableHead>
                <Th>Name</Th>
                <Th>Email</Th>
                <Th>Role</Th>
                <Th>Joined</Th>
                {canManage ? <Th>Actions</Th> : null}
              </TableHead>
              <tbody>
                {members.map((member) => {
                  // Admins cannot change or remove an owner.
                  const locked = org.role === 'admin' && member.role === 'owner';
                  const self = member.user.id === session.user.id;
                  const options = locked ? ['owner' as Role] : grantableRoles(org.role);
                  const rowError = rowErrors[member.user.id];
                  return (
                    <Tr key={member.user.id}>
                      <Td>{member.user.displayName}</Td>
                      <Td>{member.user.email ?? '—'}</Td>
                      <Td>
                        {canManage ? (
                          <div className="flex flex-col gap-1">
                            <Select
                              aria-label={`Role of ${member.user.displayName}`}
                              value={member.role}
                              disabled={locked || changeRole.isPending}
                              onChange={(e) => {
                                changeRole.mutate({ userId: member.user.id, role: e.target.value as Role });
                              }}
                            >
                              {options.map((role) => (
                                <option key={role} value={role}>
                                  {role}
                                </option>
                              ))}
                            </Select>
                            {rowError === null || rowError === undefined ? null : (
                              <MutationError error={rowError} />
                            )}
                          </div>
                        ) : (
                          <Badge>{member.role}</Badge>
                        )}
                      </Td>
                      <Td>
                        <Timestamp value={member.createdAt} />
                      </Td>
                      {canManage ? (
                        <Td>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={locked}
                            aria-label={`${self ? 'Leave organization' : 'Remove'} ${member.user.displayName}`}
                            onClick={() => {
                              remove.reset();
                              setRemoving(member);
                            }}
                          >
                            {self ? 'Leave' : 'Remove'}
                          </Button>
                        </Td>
                      ) : null}
                    </Tr>
                  );
                })}
              </tbody>
            </Table>
            <ConfirmDialog
              open={removing !== null}
              onOpenChange={(open) => {
                if (!open) setRemoving(null);
              }}
              title={removing?.user.id === session.user.id ? 'Leave organization' : 'Remove member'}
              description={
                removing === null
                  ? ''
                  : `${removing.user.displayName} will lose access to ${org.name} immediately.`
              }
              confirmLabel={removing?.user.id === session.user.id ? 'Leave' : 'Remove'}
              busy={remove.isPending}
              error={<MutationError error={remove.error} />}
              onConfirm={() => {
                if (removing !== null) remove.mutate(removing.user.id);
              }}
            />
          </>
        )
      }
    </QueryBoundary>
  );
}

function InviteForm({ onDone }: { onDone: () => void }) {
  const org = useOrg();
  const api = useApi();
  const toast = useToast();
  const [role, setRole] = useState<Role>('developer');
  const [days, setDays] = useState('7');
  // gcTime 0: the result (with the link) is dropped from the mutation cache as soon as this form unmounts.
  const create = useMutation({
    gcTime: 0,
    mutationFn: () => api.client.createInvitation(org.orgId, { role, expiresInDays: Number(days) }),
    onSuccess: () => {
      toast.push('Invitation created.');
    },
  });

  function onSubmit(event: SyntheticEvent) {
    event.preventDefault();
    create.mutate();
  }

  if (create.data !== undefined) {
    return (
      <div className="flex flex-col gap-3">
        <OneTimeSecret
          label="Invitation link"
          value={create.data.acceptUrl}
          notice="This link is shown only once."
        />
        <div className="flex justify-end">
          <Button onClick={onDone}>Done</Button>
        </div>
      </div>
    );
  }
  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <label htmlFor="invite-role">Role</label>
        <Select
          id="invite-role"
          value={role}
          onChange={(e) => {
            setRole(e.target.value as Role);
          }}
        >
          {grantableRoles(org.role).map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </Select>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="invite-days">Expires after</label>
        <Select
          id="invite-days"
          value={days}
          onChange={(e) => {
            setDays(e.target.value);
          }}
        >
          {[1, 2, 3, 4, 5, 6, 7].map((d) => (
            <option key={d} value={String(d)}>
              {d} {d === 1 ? 'day' : 'days'}
            </option>
          ))}
        </Select>
      </div>
      <MutationError error={create.error} />
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={create.isPending}>
          {create.isPending ? 'Creating…' : 'Create invitation'}
        </Button>
      </div>
    </form>
  );
}

function InviteDialog() {
  const org = useOrg();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        onClick={() => {
          setOpen(true);
        }}
      >
        Invite member
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) void queryClient.invalidateQueries({ queryKey: qk.invitations(org.orgId) });
        }}
      >
        {open ? (
          <DialogContent
            title="Invite member"
            description="Create a link that lets one person join this organization."
          >
            <div className="mt-3">
              <InviteForm
                onDone={() => {
                  setOpen(false);
                  void queryClient.invalidateQueries({ queryKey: qk.invitations(org.orgId) });
                }}
              />
            </div>
          </DialogContent>
        ) : null}
      </Dialog>
    </>
  );
}

function invitationStatus(invitation: InvitationDto): string {
  if (invitation.acceptedAt !== null) return 'Accepted';
  if (invitation.revokedAt !== null) return 'Revoked';
  return new Date(invitation.expiresAt).getTime() < Date.now() ? 'Expired' : 'Pending';
}

function InvitationsTable() {
  const org = useOrg();
  const api = useApi();
  const queryClient = useQueryClient();
  const toast = useToast();
  const query = useQuery({
    queryKey: qk.invitations(org.orgId),
    queryFn: () => api.client.listInvitations(org.orgId),
  });
  const [revoking, setRevoking] = useState<InvitationDto | null>(null);
  const revoke = useMutation({
    mutationFn: (id: string) => api.client.revokeInvitation(org.orgId, id),
    onSuccess: async () => {
      setRevoking(null);
      await queryClient.invalidateQueries({ queryKey: qk.invitations(org.orgId) });
      toast.push('Invitation revoked.');
    },
  });
  return (
    <QueryBoundary query={query}>
      {(items) =>
        items.length === 0 ? (
          <EmptyState title="No invitations" description="Invite someone to see their invitation here." />
        ) : (
          <>
            <Table caption="Invitations">
              <TableHead>
                <Th>Role</Th>
                <Th>Created</Th>
                <Th>Expires</Th>
                <Th>Status</Th>
                <Th>Actions</Th>
              </TableHead>
              <tbody>
                {items.map((invitation) => {
                  const status = invitationStatus(invitation);
                  return (
                    <Tr key={invitation.id}>
                      <Td>{invitation.role}</Td>
                      <Td>
                        <Timestamp value={invitation.createdAt} />
                      </Td>
                      <Td>
                        <Timestamp value={invitation.expiresAt} />
                      </Td>
                      <Td>{status}</Td>
                      <Td>
                        {status === 'Pending' ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            aria-label={`Revoke ${invitation.role} invitation created ${invitation.createdAt}`}
                            onClick={() => {
                              revoke.reset();
                              setRevoking(invitation);
                            }}
                          >
                            Revoke
                          </Button>
                        ) : null}
                      </Td>
                    </Tr>
                  );
                })}
              </tbody>
            </Table>
            <ConfirmDialog
              open={revoking !== null}
              onOpenChange={(open) => {
                if (!open) setRevoking(null);
              }}
              title="Revoke invitation"
              description={`The ${revoking?.role ?? ''} invitation link will stop working.`}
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
  );
}

/** S-16 members: members table with role select and remove, invitations, invite dialog. */
export function MembersSettings() {
  const org = useOrg();
  const canInvite = roleCan(org.role, 'invitations.manage');
  return (
    <section aria-labelledby="members-heading" className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <h2 id="members-heading" className="text-xl font-semibold">
          Members
        </h2>
        {canInvite ? <InviteDialog /> : null}
      </div>
      <Tabs defaultValue="members">
        <TabsList aria-label="Members and invitations">
          <TabsTrigger value="members">Members</TabsTrigger>
          {canInvite ? <TabsTrigger value="invitations">Invitations</TabsTrigger> : null}
        </TabsList>
        <TabsContent value="members">
          <MembersTable />
        </TabsContent>
        {canInvite ? (
          <TabsContent value="invitations">
            <InvitationsTable />
          </TabsContent>
        ) : null}
      </Tabs>
    </section>
  );
}
