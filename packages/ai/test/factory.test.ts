import { createFakeClock } from '@cloudforge/core';
import { describe, expect, it } from 'vitest';
import { createModelProvider } from '../src/index.js';

const clock = createFakeClock('2027-01-01T00:00:00Z');
const base = { liveCallsEnabled: false, bedrock: null } as const;

describe('createModelProvider', () => {
  it('returns null when AI is disabled', () => {
    expect(createModelProvider({ ...base, provider: 'disabled' }, { clock })).toBeNull();
  });

  it('returns the mock provider for mock', () => {
    const provider = createModelProvider({ ...base, provider: 'mock' }, { clock });
    expect(provider?.id).toBe('mock');
    expect(provider?.modelId).toBeNull();
  });
});
