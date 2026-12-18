import { STATUS_LABELS } from '@cloudforge/application';
import type { EnvironmentView } from '@cloudforge/application';
import { EndpointSchema, EventEnvelopeSchema } from '@cloudforge/contracts';
import type { EnvironmentDto, EventEnvelope, ResourceDto } from '@cloudforge/contracts';
import type { DomainEventRow, ResourceRow } from '@cloudforge/db';
import { z } from 'zod';

const EndpointsSchema = z.array(EndpointSchema);
const AttributesSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]));

export function toEnvironmentDto(view: EnvironmentView): EnvironmentDto {
  const { row } = view;
  const endpoints = EndpointsSchema.safeParse(row.endpoints);
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    status: row.status,
    statusLabel: STATUS_LABELS[row.status].label,
    target: { id: row.target.id, name: row.target.name, kind: row.target.kind },
    spec: { id: row.spec.id, name: row.spec.name },
    ref: { type: row.refType, name: row.refName, pullRequestNumber: row.pullRequestNumber },
    currentCommitSha: row.currentCommitSha,
    latestCommitSha: row.latestCommitSha,
    updateAvailable: row.latestCommitSha !== null && row.latestCommitSha !== row.currentCommitSha,
    ttlHours: row.ttlHours,
    expiresAt: row.expiresAt.toISOString(),
    extensionCount: row.extensionCount,
    endpoints: endpoints.success ? endpoints.data : [],
    activeOperationId: row.activeOperationId,
    openPlanId: row.openPlanId,
    lastAppliedPlanId: row.lastAppliedPlanId,
    deleteRequestedAt: row.deleteRequestedAt === null ? null : row.deleteRequestedAt.toISOString(),
    deleteReason: row.deleteReason,
    needsInterventionReason: row.needsInterventionReason,
    cost: view.cost,
    version: row.version,
    createdBy: view.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: row.deletedAt === null ? null : row.deletedAt.toISOString(),
  };
}

export function toResourceDto(row: ResourceRow): ResourceDto {
  const attributes = AttributesSchema.safeParse(row.attributes);
  return {
    address: row.address,
    resourceType: row.resourceType,
    component: row.component,
    status: row.status,
    providerId: row.providerId,
    attributes: attributes.success ? attributes.data : {},
    lastObservedAt: row.lastObservedAt === null ? null : row.lastObservedAt.toISOString(),
  };
}

/** A stored domain event as the public envelope (EVENTS section 1). */
export function toEventEnvelope(row: DomainEventRow): EventEnvelope {
  return EventEnvelopeSchema.parse({
    id: row.id,
    type: row.type,
    schemaVersion: 1,
    source: 'cloudforge',
    organizationId: row.organizationId,
    sequence: Number(row.seq),
    subject: { kind: row.subjectKind, id: row.subjectId },
    environmentId: row.environmentId,
    correlationId: row.correlationId,
    causationId: row.causationId,
    occurredAt: row.occurredAt.toISOString(),
    data: row.data,
  });
}
