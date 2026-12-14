import type { Actor } from '../deps.js';
import type { Principal } from '../domain/authz.js';

type AuditActor = { type: 'user' | 'api_key' | 'system'; id: string | null };

/** Audit actor for a service {@link Actor}. */
export function auditActor(actor: Actor): AuditActor {
  switch (actor.kind) {
    case 'user':
      return { type: 'user', id: actor.userId };
    case 'api_key':
      return { type: 'api_key', id: actor.apiKeyId };
    case 'system':
      return { type: 'system', id: null };
  }
}

/** The service {@link Actor} for an authenticated principal, or null for anonymous. */
export function actorOf(principal: Principal): Actor | null {
  switch (principal.kind) {
    case 'user':
      return { kind: 'user', userId: principal.userId };
    case 'api_key':
      return { kind: 'api_key', apiKeyId: principal.apiKeyId };
    case 'anonymous':
      return null;
  }
}
