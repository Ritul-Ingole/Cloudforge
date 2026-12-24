'use client';

import { EVENT_TYPES } from '@cloudforge/contracts';
import type { WebhookDeliveryDto, WebhookSubscriptionDto } from '@cloudforge/contracts';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { SyntheticEvent } from 'react';
import { useApi } from '../../lib/api';
import { useOrg } from '../../lib/org-context';
import { qk } from '../../lib/query-keys';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/Checkbox';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { Dialog, DialogContent } from '../ui/dialog';
import { EmptyState } from '../ui/empty-state';
import { Input } from '../ui/input';
import { LoadMore } from '../ui/LoadMore';
import { Select } from '../ui/select';
import { Table, TableHead, Td, Th, Tr } from '../ui/Table';
import { Timestamp } from '../ui/timestamp';
import { useToast } from '../ui/toast';
import { OneTimeSecret } from './OneTimeSecret';
import { MutationError, QueryBoundary } from './SectionState';

const STATUS_FILTERS = ['all', 'pending', 'retrying', 'succeeded', 'abandoned'] as const;
type StatusFilter = (typeof STATUS_FILTERS)[number];

function CreateWebhookForm({ onDone }: { onDone: () => void }) {
  const org = useOrg();
  const api = useApi();
  const toast = useToast();
  const [url, setUrl] = useState('');
  const [description, setDescription] = useState('');
  const [all, setAll] = useState(true);
  const [types, setTypes] = useState<string[]>([]);
  const [attempted, setAttempted] = useState(false);
  // gcTime 0: the signing secret leaves the mutation cache as soon as this form unmounts.
  const create = useMutation({
    gcTime: 0,
    mutationFn: () =>
      api.client.createWebhookSubscription(org.orgId, {
        url: url.trim(),
        eventTypes: all ? ['*'] : types,
        ...(description.trim() === '' ? {} : { description: description.trim() }),
      }),
    onSuccess: () => {
      toast.push('Webhook created.');
    },
  });

  const urlOk = url.trim().length >= 1 && url.trim().length <= 500;
  const typesOk = all || types.length >= 1;

  function onSubmit(event: SyntheticEvent) {
    event.preventDefault();
    setAttempted(true);
    if (urlOk && typesOk) create.mutate();
  }

  if (create.data !== undefined) {
    return (
      <div className="flex flex-col gap-3">
        <OneTimeSecret
          label="Signing secret"
          value={create.data.secret}
          notice="This secret is shown only once."
        />
        <div className="flex justify-end">
          <Button onClick={onDone}>Done</Button>
        </div>
      </div>
    );
  }
  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <label htmlFor="webhook-url">Endpoint URL</label>
        <Input
          id="webhook-url"
          value={url}
          maxLength={500}
          placeholder="https://example.com/cloudforge"
          aria-invalid={attempted && !urlOk}
          onChange={(e) => {
            setUrl(e.target.value);
          }}
        />
        {attempted && !urlOk ? (
          <p className="text-sm text-danger">Enter the URL that receives events.</p>
        ) : null}
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="webhook-description">Description (optional)</label>
        <Input
          id="webhook-description"
          value={description}
          maxLength={200}
          onChange={(e) => {
            setDescription(e.target.value);
          }}
        />
      </div>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1">Events</legend>
        <Checkbox
          label="All events"
          checked={all}
          onCheckedChange={(checked) => {
            setAll(checked);
          }}
        />
        {all ? null : (
          <div className="grid max-h-48 grid-cols-1 gap-1 overflow-y-auto sm:grid-cols-2">
            {EVENT_TYPES.map((type) => (
              <Checkbox
                key={type}
                label={<code className="font-mono text-sm">{type}</code>}
                checked={types.includes(type)}
                onCheckedChange={(checked) => {
                  setTypes((current) => (checked ? [...current, type] : current.filter((t) => t !== type)));
                }}
              />
            ))}
          </div>
        )}
        {attempted && !typesOk ? <p className="text-sm text-danger">Choose at least one event.</p> : null}
      </fieldset>
      <MutationError error={create.error} />
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={create.isPending}>
          {create.isPending ? 'Creating…' : 'Create webhook'}
        </Button>
      </div>
    </form>
  );
}

function CreateWebhookDialog() {
  const org = useOrg();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const close = () => {
    setOpen(false);
    void queryClient.invalidateQueries({ queryKey: qk.webhooks(org.orgId) });
  };
  return (
    <>
      <Button
        onClick={() => {
          setOpen(true);
        }}
      >
        Create webhook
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
            title="Create webhook"
            description="CloudForge sends signed events to this URL. The signing secret is shown once."
          >
            <div className="mt-3">
              <CreateWebhookForm onDone={close} />
            </div>
          </DialogContent>
        ) : null}
      </Dialog>
    </>
  );
}

function RotateDialog({
  subscription,
  onClose,
}: {
  subscription: WebhookSubscriptionDto;
  onClose: () => void;
}) {
  const org = useOrg();
  const api = useApi();
  const toast = useToast();
  // gcTime 0, as for creation: the new secret is not kept after the dialog closes.
  const rotate = useMutation({
    gcTime: 0,
    mutationFn: () => api.client.rotateWebhookSecret(org.orgId, subscription.id),
    onSuccess: () => {
      toast.push('Signing secret rotated.');
    },
  });
  if (rotate.data !== undefined) {
    return (
      <Dialog open onOpenChange={onClose}>
        <DialogContent title="New signing secret" description="The previous secret no longer works.">
          <div className="mt-3 flex flex-col gap-3">
            <OneTimeSecret
              label="Signing secret"
              value={rotate.data.secret}
              notice="This secret is shown only once."
            />
            <div className="flex justify-end">
              <Button onClick={onClose}>Done</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Rotate signing secret"
      description={`The current secret of ${subscription.url} stops working at once. Update the receiver with the new secret.`}
      confirmLabel="Rotate"
      busy={rotate.isPending}
      error={<MutationError error={rotate.error} />}
      onConfirm={() => {
        rotate.mutate();
      }}
    />
  );
}

function Deliveries({ subscription }: { subscription: WebhookSubscriptionDto }) {
  const org = useOrg();
  const api = useApi();
  const [status, setStatus] = useState<StatusFilter>('all');
  const query = useInfiniteQuery({
    queryKey: qk.webhookDeliveries(org.orgId, subscription.id, status),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      api.client.listWebhookDeliveries(org.orgId, subscription.id, {
        status: status === 'all' ? undefined : status,
        cursor: pageParam,
        limit: 20,
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows: WebhookDeliveryDto[] = query.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <section aria-labelledby="deliveries-heading" className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h3 id="deliveries-heading" className="text-lg font-semibold">
          Deliveries
        </h3>
        <div className="flex items-center gap-2">
          <label htmlFor="delivery-status">Status</label>
          <Select
            id="delivery-status"
            className="w-40"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value as StatusFilter);
            }}
          >
            {STATUS_FILTERS.map((s) => (
              <option key={s} value={s}>
                {s === 'all' ? 'All' : s}
              </option>
            ))}
          </Select>
        </div>
      </div>
      <QueryBoundary query={query}>
        {() =>
          rows.length === 0 ? (
            <EmptyState
              title="No deliveries"
              description="Deliveries appear here after an event or a test."
            />
          ) : (
            <>
              <Table caption={`Deliveries of ${subscription.url}`}>
                <TableHead>
                  <Th>Event</Th>
                  <Th>Status</Th>
                  <Th>Attempts</Th>
                  <Th>Response</Th>
                  <Th>Next attempt</Th>
                  <Th>Created</Th>
                </TableHead>
                <tbody>
                  {rows.map((d) => (
                    <Tr key={d.id}>
                      <Td>
                        <code className="font-mono">{d.eventType}</code>
                      </Td>
                      <Td>
                        <Badge
                          variant={
                            d.status === 'succeeded'
                              ? 'success'
                              : d.status === 'abandoned'
                                ? 'danger'
                                : 'neutral'
                          }
                        >
                          {d.status}
                        </Badge>
                      </Td>
                      <Td>{d.attemptCount}</Td>
                      <Td>
                        {d.lastError !== null
                          ? d.lastError
                          : d.lastStatusCode !== null
                            ? `HTTP ${String(d.lastStatusCode)}`
                            : '—'}
                      </Td>
                      <Td>{d.nextAttemptAt === null ? '—' : <Timestamp value={d.nextAttemptAt} />}</Td>
                      <Td>
                        <Timestamp value={d.createdAt} />
                      </Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
              <LoadMore
                hasMore={query.hasNextPage}
                loading={query.isFetchingNextPage}
                onLoadMore={() => {
                  void query.fetchNextPage();
                }}
              />
            </>
          )
        }
      </QueryBoundary>
    </section>
  );
}

function eventsLabel(types: string[]): string {
  return types.includes('*') ? 'All events' : types.join(', ');
}

/** S-16 webhooks: list, create (secret shown once), test, rotate, re-enable, delete and the delivery history. */
export function WebhooksSection() {
  const org = useOrg();
  const api = useApi();
  const queryClient = useQueryClient();
  const toast = useToast();
  const query = useQuery({
    queryKey: qk.webhooks(org.orgId),
    queryFn: () => api.client.listWebhookSubscriptions(org.orgId),
  });
  const [deleting, setDeleting] = useState<WebhookSubscriptionDto | null>(null);
  const [rotating, setRotating] = useState<WebhookSubscriptionDto | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey: qk.webhooks(org.orgId) });

  const remove = useMutation({
    mutationFn: (id: string) => api.client.deleteWebhookSubscription(org.orgId, id),
    onSuccess: async () => {
      setDeleting(null);
      setViewing(null);
      await refresh();
      toast.push('Webhook deleted.');
    },
  });
  const test = useMutation({
    mutationFn: (id: string) => api.client.testWebhookSubscription(org.orgId, id),
    onSuccess: async () => {
      await refresh();
      toast.push('Test delivery queued.');
    },
  });
  const enable = useMutation({
    mutationFn: (id: string) => api.client.updateWebhookSubscription(org.orgId, id, { status: 'active' }),
    onSuccess: async () => {
      await refresh();
      toast.push('Webhook enabled.');
    },
  });

  return (
    <section aria-labelledby="webhooks-heading" className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <h2 id="webhooks-heading" className="text-xl font-semibold">
          Webhooks
        </h2>
        <CreateWebhookDialog />
      </div>
      <QueryBoundary query={query}>
        {(subscriptions) =>
          subscriptions.length === 0 ? (
            <EmptyState
              title="No webhooks"
              description="Create a webhook to send CloudForge events to your own service."
            />
          ) : (
            <>
              <MutationError error={test.error ?? enable.error} />
              <Table caption="Webhook subscriptions">
                <TableHead>
                  <Th>URL</Th>
                  <Th>Events</Th>
                  <Th>Status</Th>
                  <Th>Created</Th>
                  <Th>Actions</Th>
                </TableHead>
                <tbody>
                  {subscriptions.map((s) => (
                    <Tr key={s.id}>
                      <Td>
                        <code className="break-all font-mono">{s.url}</code>
                        {s.description === null ? null : (
                          <p className="text-sm text-text-muted">{s.description}</p>
                        )}
                      </Td>
                      <Td>{eventsLabel(s.eventTypes)}</Td>
                      <Td>
                        {s.status === 'active' ? (
                          <Badge variant="success">Active</Badge>
                        ) : (
                          <Badge variant="danger">Disabled</Badge>
                        )}
                        {s.consecutiveFailures > 0 ? (
                          <p className="text-sm text-text-muted">
                            {s.consecutiveFailures} failed{' '}
                            {s.consecutiveFailures === 1 ? 'attempt' : 'attempts'} in a row
                          </p>
                        ) : null}
                      </Td>
                      <Td>
                        <Timestamp value={s.createdAt} />
                      </Td>
                      <Td>
                        <div className="flex flex-wrap gap-1">
                          <Button
                            variant="secondary"
                            size="sm"
                            aria-label={`Deliveries of ${s.url}`}
                            onClick={() => {
                              setViewing(viewing === s.id ? null : s.id);
                            }}
                          >
                            Deliveries
                          </Button>
                          {s.status === 'active' ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              aria-label={`Send test to ${s.url}`}
                              disabled={test.isPending}
                              onClick={() => {
                                test.mutate(s.id);
                              }}
                            >
                              Send test
                            </Button>
                          ) : (
                            <Button
                              variant="secondary"
                              size="sm"
                              aria-label={`Enable ${s.url}`}
                              disabled={enable.isPending}
                              onClick={() => {
                                enable.mutate(s.id);
                              }}
                            >
                              Enable
                            </Button>
                          )}
                          <Button
                            variant="secondary"
                            size="sm"
                            aria-label={`Rotate secret of ${s.url}`}
                            onClick={() => {
                              setRotating(s);
                            }}
                          >
                            Rotate secret
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            aria-label={`Delete ${s.url}`}
                            onClick={() => {
                              remove.reset();
                              setDeleting(s);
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
              {(() => {
                const shown = subscriptions.find((s) => s.id === viewing);
                return shown === undefined ? null : <Deliveries subscription={shown} />;
              })()}
              {rotating === null ? null : (
                <RotateDialog
                  subscription={rotating}
                  onClose={() => {
                    setRotating(null);
                  }}
                />
              )}
              <ConfirmDialog
                open={deleting !== null}
                onOpenChange={(open) => {
                  if (!open) setDeleting(null);
                }}
                title="Delete webhook"
                description={`Deliveries to ${deleting?.url ?? ''} stop and its delivery history is deleted.`}
                confirmLabel="Delete"
                busy={remove.isPending}
                error={<MutationError error={remove.error} />}
                onConfirm={() => {
                  if (deleting !== null) remove.mutate(deleting.id);
                }}
              />
            </>
          )
        }
      </QueryBoundary>
    </section>
  );
}
