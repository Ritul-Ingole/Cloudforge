import { createFakeClock } from '@cloudforge/core';
import { describe, expect, it } from 'vitest';
import { AiConfigError, createModelProvider } from '../src/index.js';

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

  it('throws a configuration error for bedrock until CF-070 adds it', () => {
    const make = () =>
      createModelProvider(
        { provider: 'bedrock', liveCallsEnabled: true, bedrock: { region: 'ap-south-1', modelId: 'm' } },
        { clock },
      );
    expect(make).toThrow(AiConfigError);
    expect(make).toThrow('bedrock provider implemented in CF-070');
  });
});
