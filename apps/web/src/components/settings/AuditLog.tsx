'use client';

import type { AuditEventDto } from '@cloudforge/contracts';
import { useInfiniteQuery } from '@tanstack/react-query';
import { CheckCircle2, CircleAlert, ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import type { SyntheticEvent } from 'react';
import { useApi } from '../../lib/api';
import { qk } from '../../lib/query-keys';
import { useOrg } from '../../lib/org-context';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { Input } from '../ui/input';
import { LoadMore } from '../ui/LoadMore';
import { Table, TableHead, Td, Th, Tr } from '../ui/Table';
import { Timestamp } from '../ui/timestamp';
import { QueryBoundary } from './SectionState';

type Filters = { action: string; actorId: string; from: string; to: string };
const NO_FILTERS: Filters = { action: '', actorId: '', from: '', to: '' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const short = (id: string | null) => (id === null ? '' : id.slice(0, 8));

function isoOrNull(local: string): string | null | undefined {
  if (local === '') return undefined;
  const date = new Date(local);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function Outcome({ outcome }: { outcome: AuditEventDto['outcome'] }) {
  if (outcome === 'success') {
    return (
      <Badge variant="success">
        <CheckCircle2 aria-hidden="true" className="size-3" /> success
      </Badge>
    );
  }
  return (
    <Badge variant={outcome === 'denied' ? 'warning' : 'danger'}>
      {outcome === 'denied' ? (
        <ShieldAlert aria-hidden="true" className="size-3" />
      ) : (
        <CircleAlert aria-hidden="true" className="size-3" />
      )}{' '}
      {outcome}
    </Badge>
  );
}

/** S-17 audit: newest first, filters for action, actor and date range, and "Load more". */
export function AuditLog() {
  const org = useOrg();
  const api = useApi();
  const [form, setForm] = useState<Filters>(NO_FILTERS);
  const [applied, setApplied] = useState<Filters>(NO_FILTERS);
  const [problems, setProblems] = useState<string[]>([]);

  const query = useInfiniteQuery({
    queryKey: qk.audit(org.orgId, applied),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      api.client.listAuditEvents(org.orgId, {
        action: applied.action === '' ? undefined : applied.action,
        actorId: applied.actorId === '' ? undefined : applied.actorId,
        from: isoOrNull(applied.from) ?? undefined,
        to: isoOrNull(applied.to) ?? undefined,
        cursor: pageParam,
        limit: 20,
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

  function onSubmit(event: SyntheticEvent) {
    event.preventDefault();
    const found: string[] = [];
    if (form.action.length > 80) found.push('Action can have at most 80 characters.');
    if (form.actorId !== '' && !UUID.test(form.actorId))
      found.push('Actor must be a user or API key ID (UUID).');
    if (isoOrNull(form.from) === null) found.push('"From" is not a valid date.');
    if (isoOrNull(form.to) === null) found.push('"To" is not a valid date.');
    setProblems(found);
    if (found.length === 0) setApplied(form);
  }

  const set = (key: keyof Filters) => (e: { target: { value: string } }) => {
    setForm((current) => ({ ...current, [key]: e.target.value }));
  };

  return (
    <section aria-labelledby="audit-heading" className="flex flex-col gap-4">
      <h1 id="audit-heading" className="text-2xl font-semibold">
        Audit
      </h1>
      <form onSubmit={onSubmit} noValidate className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor="audit-action">Action</label>
          <Input
            id="audit-action"
            placeholder="for example member.removed"
            value={form.action}
            onChange={set('action')}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="audit-actor">Actor ID</label>
          <Input id="audit-actor" value={form.actorId} onChange={set('actorId')} />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="audit-from">From</label>
          <Input id="audit-from" type="datetime-local" value={form.from} onChange={set('from')} />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="audit-to">To</label>
          <Input id="audit-to" type="datetime-local" value={form.to} onChange={set('to')} />
        </div>
        <Button type="submit">Apply filters</Button>
        <Button
          variant="secondary"
          onClick={() => {
            setForm(NO_FILTERS);
            setApplied(NO_FILTERS);
            setProblems([]);
          }}
        >
          Clear
        </Button>
      </form>
      {problems.length === 0 ? null : (
        <ul role="alert" className="list-disc pl-5 text-sm text-danger">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      <QueryBoundary query={query}>
        {(data) => {
          const events = data.pages.flatMap((page) => page.items);
          return events.length === 0 ? (
            <EmptyState title="No audit events" description="Nothing matches these filters yet." />
          ) : (
            <>
              <Table caption="Audit events, newest first">
                <TableHead>
                  <Th>Time</Th>
                  <Th>Actor</Th>
                  <Th>Action</Th>
                  <Th>Target</Th>
                  <Th>Outcome</Th>
                  <Th>Request ID</Th>
                </TableHead>
                <tbody>
                  {events.map((event) => (
                    <Tr key={event.id}>
                      <Td>
                        <Timestamp value={event.occurredAt} />
                      </Td>
                      <Td>
                        {event.actor.displayName}{' '}
                        <span className="text-text-muted">({event.actor.kind})</span>
                      </Td>
                      <Td>
                        <code className="font-mono">{event.action}</code>
                      </Td>
                      <Td>
                        {event.target === null ? '—' : `${event.target.kind} ${short(event.target.id)}`}
                      </Td>
                      <Td>
                        <Outcome outcome={event.outcome} />
                      </Td>
                      <Td>
                        <code className="font-mono text-sm">{event.requestId ?? '—'}</code>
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
          );
        }}
      </QueryBoundary>
    </section>
  );
}
