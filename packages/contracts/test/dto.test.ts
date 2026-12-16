import { describe, expect, it } from 'vitest';
import {
  ApiKeyDtoSchema,
  AuditEventDtoSchema,
  AuditEventsQuerySchema,
  CreateApiKeyRequestSchema,
  CreateApiKeyResponseSchema,
  OrganizationDtoSchema,
} from '../src/index.js';

const base = {
  id: '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10',
  slug: 'acme',
  name: 'Acme',
  createdAt: '2027-01-05T10:22:31.123Z',
};

describe('OrganizationDtoSchema', () => {
  it('accepts a role for users and null for API keys', () => {
    expect(OrganizationDtoSchema.parse({ ...base, role: 'admin' }).role).toBe('admin');
    expect(OrganizationDtoSchema.parse({ ...base, role: null }).role).toBeNull();
  });

  it('rejects an unknown role, a missing role and unknown fields', () => {
    expect(OrganizationDtoSchema.safeParse({ ...base, role: 'root' }).success).toBe(false);
    expect(OrganizationDtoSchema.safeParse(base).success).toBe(false);
    expect(OrganizationDtoSchema.safeParse({ ...base, role: 'owner', extra: 1 }).success).toBe(false);
  });
});

describe('API key DTOs', () => {
  const key = {
    id: base.id,
    name: 'ci',
    keyPrefix: 'cfk_AB12CD34EF56',
    scopes: ['read'],
    createdAt: base.createdAt,
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };

  it('ApiKeyDtoSchema has no place for a secret', () => {
    expect(ApiKeyDtoSchema.safeParse(key).success).toBe(true);
    expect(ApiKeyDtoSchema.safeParse({ ...key, secret: 'cfk_x' }).success).toBe(false);
    expect(ApiKeyDtoSchema.safeParse({ ...key, secretHash: 'abc' }).success).toBe(false);
  });

  it('CreateApiKeyResponseSchema carries the full key next to the DTO', () => {
    expect(CreateApiKeyResponseSchema.safeParse({ apiKey: key, secret: 'cfk_full' }).success).toBe(true);
    expect(CreateApiKeyResponseSchema.safeParse({ apiKey: key }).success).toBe(false);
  });

  it('CreateApiKeyRequestSchema validates name, scopes and expiry', () => {
    const ok = { name: ' ci key ', scopes: ['read', 'environments:write'], expiresInDays: 30 };
    expect(CreateApiKeyRequestSchema.parse(ok).name).toBe('ci key');
    expect(CreateApiKeyRequestSchema.safeParse({ name: 'x', scopes: ['read'] }).success).toBe(true);
    for (const bad of [
      { name: '', scopes: ['read'] },
      { name: 'x'.repeat(101), scopes: ['read'] },
      { name: 'x', scopes: [] },
      { name: 'x', scopes: ['read', 'read'] },
      { name: 'x', scopes: ['admin'] },
      { name: 'x', scopes: ['read'], expiresInDays: 0 },
      { name: 'x', scopes: ['read'], expiresInDays: 366 },
      { name: 'x', scopes: ['read'], expiresInDays: 1.5 },
      { name: 'x', scopes: ['read'], extra: true },
    ]) {
      expect(CreateApiKeyRequestSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('audit DTOs', () => {
  const event = {
    id: base.id,
    actor: { kind: 'user', id: base.id, displayName: 'Alice' },
    action: 'org.created',
    target: { kind: 'organization', id: base.id },
    outcome: 'success',
    requestId: null,
    metadata: { slug: 'acme' },
    occurredAt: base.createdAt,
  };

  it('AuditEventDtoSchema matches the shape in API.md section 6', () => {
    expect(AuditEventDtoSchema.safeParse(event).success).toBe(true);
    expect(AuditEventDtoSchema.safeParse({ ...event, target: null }).success).toBe(true);
    expect(AuditEventDtoSchema.safeParse({ ...event, outcome: 'maybe' }).success).toBe(false);
    expect(AuditEventDtoSchema.safeParse({ ...event, extra: 1 }).success).toBe(false);
  });

  it('AuditEventsQuerySchema applies defaults and rejects bad filters, sorts and long cursors', () => {
    expect(AuditEventsQuerySchema.parse({}).limit).toBe(20);
    expect(AuditEventsQuerySchema.parse({ limit: '100', sort: '-occurredAt' }).limit).toBe(100);
    for (const bad of [
      { limit: '0' },
      { limit: '101' },
      { actorId: 'x' },
      { from: '2027-01-05' },
      { to: 'soon' },
      { sort: 'occurredAt' },
      { cursor: 'a'.repeat(513) },
      { unknown: '1' },
    ]) {
      expect(AuditEventsQuerySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
