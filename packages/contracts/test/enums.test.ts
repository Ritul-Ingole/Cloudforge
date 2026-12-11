import { describe, expect, it } from 'vitest';
import {
  ANALYSIS_STATUSES,
  API_KEY_SCOPES,
  APPROVAL_STATUSES,
  COST_STATUSES,
  DELETE_REASONS,
  ENVIRONMENT_STATUSES,
  FAILURE_CLASSES,
  NON_TERMINAL_PLAN_STATUSES,
  OPERATION_PHASES,
  OPERATION_STATUSES,
  OPERATION_TYPES,
  PLAN_STATUSES,
  PLANNING_PROFILES,
  ROLES,
  TARGET_KINDS,
  TERMINAL_OPERATION_STATUSES,
  UNSAFE_PHASES,
} from '../src/enums.js';

// Expected lists are copied from docs/specs/STATE_MACHINES.md, DATA_MODEL.md and API.md section 3.
describe('enums', () => {
  it.each<[string, readonly string[], string[]]>([
    ['ROLES', ROLES, ['owner', 'admin', 'developer', 'viewer']],
    ['TARGET_KINDS', TARGET_KINDS, ['simulated', 'local_docker', 'aws']],
    [
      'ENVIRONMENT_STATUSES',
      ENVIRONMENT_STATUSES,
      [
        'pending',
        'provisioning',
        'ready',
        'updating',
        'degraded',
        'failed',
        'deleting',
        'deleted',
        'needs_intervention',
      ],
    ],
    [
      'PLAN_STATUSES',
      PLAN_STATUSES,
      [
        'rejected',
        'compiled',
        'preparing',
        'awaiting_approval',
        'approved',
        'applying',
        'applied',
        'failed',
        'superseded',
        'expired',
        'cancelled',
      ],
    ],
    ['APPROVAL_STATUSES', APPROVAL_STATUSES, ['active', 'consumed', 'expired', 'revoked', 'invalidated']],
    ['OPERATION_TYPES', OPERATION_TYPES, ['analyze', 'prepare', 'apply', 'destroy', 'reconcile']],
    [
      'OPERATION_STATUSES',
      OPERATION_STATUSES,
      [
        'queued',
        'running',
        'retry_wait',
        'cancel_requested',
        'succeeded',
        'failed',
        'cancelled',
        'outcome_unknown',
      ],
    ],
    ['FAILURE_CLASSES', FAILURE_CLASSES, ['retryable', 'non_retryable', 'uncertain']],
    ['ANALYSIS_STATUSES', ANALYSIS_STATUSES, ['queued', 'running', 'succeeded', 'unsupported', 'failed']],
    [
      'API_KEY_SCOPES',
      API_KEY_SCOPES,
      ['read', 'environments:write', 'plans:approve-local', 'webhooks:manage'],
    ],
    ['PLANNING_PROFILES', PLANNING_PROFILES, ['minimal-cost', 'balanced']],
    ['COST_STATUSES', COST_STATUSES, ['exact', 'estimated', 'provisional', 'partial', 'unknown']],
    ['DELETE_REASONS', DELETE_REASONS, ['manual', 'ttl', 'pr_closed', 'api', 'admin_force']],
    [
      'TERMINAL_OPERATION_STATUSES',
      TERMINAL_OPERATION_STATUSES,
      ['succeeded', 'failed', 'cancelled', 'outcome_unknown'],
    ],
    [
      'NON_TERMINAL_PLAN_STATUSES',
      NON_TERMINAL_PLAN_STATUSES,
      ['compiled', 'preparing', 'awaiting_approval', 'approved', 'applying'],
    ],
  ])('%s matches the documented values', (_name, actual, expected) => {
    expect([...actual]).toEqual(expected);
  });

  it('has no duplicate values in any enum', () => {
    for (const list of [ROLES, ENVIRONMENT_STATUSES, PLAN_STATUSES, OPERATION_STATUSES, API_KEY_SCOPES]) {
      expect(new Set(list).size).toBe(list.length);
    }
  });
});

describe('operation phases', () => {
  it('lists the phases of every operation type in order', () => {
    expect(OPERATION_PHASES).toEqual({
      analyze: ['fetch_source', 'detect', 'store'],
      prepare: ['fetch_source', 'build', 'generate', 'plan', 'check', 'store'],
      apply: ['verify_approval', 'provision', 'verify_health', 'finalize'],
      destroy: ['plan_destroy', 'ownership_check', 'destroy', 'verify_absent', 'finalize'],
      reconcile: ['observe', 'compare', 'verify_health', 'finalize'],
    });
  });

  it('marks only provision (apply) and destroy (destroy) as unsafe', () => {
    expect(UNSAFE_PHASES).toEqual({
      analyze: [],
      prepare: [],
      apply: ['provision'],
      destroy: ['destroy'],
      reconcile: [],
    });
  });

  it('only names unsafe phases that exist in the type', () => {
    for (const type of OPERATION_TYPES) {
      for (const phase of UNSAFE_PHASES[type]) expect(OPERATION_PHASES[type]).toContain(phase);
    }
  });
});
