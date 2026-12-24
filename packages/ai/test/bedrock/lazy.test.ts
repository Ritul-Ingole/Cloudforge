import { createFakeClock } from '@cloudforge/core';
import { describe, expect, it, vi } from 'vitest';
import { AiConfigError, createBedrockProvider, createModelProvider } from '../../src/index.js';
import type { AiConfig, StructuredRequest } from '../../src/index.js';
import './guard.js';

/**
 * The SDK module is replaced by a stand-in that counts how often it is loaded and how often a client is built. The
 * stand-in never sends anything.
 */
const probe = vi.hoisted(() => ({ loaded: 0, built: [] as unknown[], sent: 0 }));

vi.mock('@aws-sdk/client-bedrock-runtime', () => {
  probe.loaded += 1;
  class BedrockRuntimeClient {
    constructor(config: unknown) {
      probe.built.push(config);
    }
    send(): Promise<unknown> {
      probe.sent += 1;
      return Promise.resolve({
        stopReason: 'tool_use',
        output: {
          message: {
            role: 'assistant',
            content: [
              { toolUse: { toolUseId: 't', name: 'submit_environment_proposal', input: { ok: true } } },
            ],
          },
        },
        usage: { inputTokens: 1, outputTokens: 1 },
        metrics: { latencyMs: 1 },
      });
    }
  }
  class ConverseCommand {
    constructor(readonly input: unknown) {}
  }
  return { BedrockRuntimeClient, ConverseCommand };
});

const clock = createFakeClock('2027-01-01T00:00:00Z');
const request: StructuredRequest = {
  system: 's',
  messages: [{ role: 'user', content: 'u' }],
  toolName: 'submit_environment_proposal',
  jsonSchema: { type: 'object' },
  maxOutputTokens: 2000,
  temperature: 0,
  timeoutMs: 1000,
  metadata: { feature: 'architect', templateVersion: 'architect-v1', organizationId: 'o', caseKey: 'k' },
};
const bedrockConfig: AiConfig = {
  provider: 'bedrock',
  liveCallsEnabled: true,
  bedrock: { region: 'ap-south-1', modelId: 'model-x' },
};

describe('T-AI-07 lazy client', () => {
  it('T-AI-07 loads no SDK and builds no client for disabled, mock or a created bedrock provider', () => {
    createModelProvider({ provider: 'disabled', liveCallsEnabled: false, bedrock: null }, { clock });
    createModelProvider({ provider: 'mock', liveCallsEnabled: false, bedrock: null }, { clock });
    createBedrockProvider({ region: 'ap-south-1', modelId: 'm' });
    createModelProvider(bedrockConfig, { clock });
    expect(probe.loaded).toBe(0);
    expect(probe.built).toEqual([]);
  });

  it('T-AI-07 builds the client once, on the first call, with the region and no SDK retries', async () => {
    const provider = createBedrockProvider({ region: 'ap-south-1', modelId: 'm' });
    expect(probe.built).toEqual([]);
    await provider.generateStructured(request);
    await provider.generateStructured(request);
    expect(probe.built).toEqual([{ region: 'ap-south-1', maxAttempts: 1 }]);
    expect(probe.loaded).toBe(1);
    expect(probe.sent).toBe(2);
  });
});

describe('T-AI-07 createModelProvider selection', () => {
  // The live flag is also covered by packages/config/test/load.test.ts ("Bedrock block"), and the `mock` default of the
  // test configuration by packages/test-utils/test/utils.test.ts line 210. Only the factory's own checks are here.
  it('T-AI-07 selects the mock provider for mock', () => {
    const provider = createModelProvider(
      { provider: 'mock', liveCallsEnabled: false, bedrock: null },
      { clock },
    );
    expect(provider?.id).toBe('mock');
  });

  it('T-AI-07 throws AiConfigError for bedrock without the live flag', () => {
    const make = () => createModelProvider({ ...bedrockConfig, liveCallsEnabled: false }, { clock });
    expect(make).toThrow(AiConfigError);
    expect(make).toThrow('AI_LIVE_CALLS_ENABLED');
  });

  it.each([
    ['no bedrock settings', null],
    ['an empty region', { region: '', modelId: 'm' }],
    ['an empty model id', { region: 'ap-south-1', modelId: '' }],
  ])('T-AI-07 throws AiConfigError for bedrock with %s', (_label, bedrock) => {
    const make = () => createModelProvider({ ...bedrockConfig, bedrock }, { clock });
    expect(make).toThrow(AiConfigError);
    expect(make).toThrow('BEDROCK_REGION and BEDROCK_MODEL_ID');
  });

  it('T-AI-07 gives a bedrock provider with the configured model id and builds no client', () => {
    const builtBefore = probe.built.length;
    const provider = createModelProvider(bedrockConfig, { clock });
    expect(provider?.id).toBe('bedrock');
    expect(provider?.modelId).toBe('model-x');
    expect(probe.built).toHaveLength(builtBefore);
  });
});
