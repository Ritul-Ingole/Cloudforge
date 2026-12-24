import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import type { ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime';
import { mockClient } from 'aws-sdk-client-mock';
import https from 'node:https';
import { describe, expect, it, vi } from 'vitest';
import { createBedrockProvider } from '../../src/index.js';
import type { ModelProvider, StructuredRequest } from '../../src/index.js';
import { httpsRequest } from './guard.js';

const MODEL = 'test-model-id';

function setup(cfg: { timeoutMs?: number } = {}) {
  const client = new BedrockRuntimeClient({ region: 'ap-south-1', maxAttempts: 1 });
  const bedrock = mockClient(client);
  const provider: ModelProvider = createBedrockProvider({
    region: 'ap-south-1',
    modelId: MODEL,
    client,
    ...cfg,
  });
  return { bedrock, provider };
}

const request = (over: Partial<StructuredRequest> = {}): StructuredRequest => ({
  system: 'You are a test.',
  messages: [{ role: 'user', content: 'hello' }],
  toolName: 'submit_environment_proposal',
  jsonSchema: { type: 'object', properties: { summary: { type: 'string' } } },
  maxOutputTokens: 2000,
  temperature: 0,
  timeoutMs: 1000,
  metadata: { feature: 'architect', templateVersion: 'architect-v1', organizationId: 'org', caseKey: 'k' },
  ...over,
});

const toolReply = (over: Partial<ConverseCommandOutput> = {}): ConverseCommandOutput => ({
  $metadata: {},
  stopReason: 'tool_use',
  output: {
    message: {
      role: 'assistant',
      content: [
        { toolUse: { toolUseId: 't1', name: 'submit_environment_proposal', input: { summary: 'ok' } } },
      ],
    },
  },
  usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
  metrics: { latencyMs: 456 },
  ...over,
});

describe('T-AI-07 the guard', () => {
  it('T-AI-07 makes https.request throw, so a live call cannot happen', () => {
    expect(() => https.request('https://bedrock-runtime.ap-south-1.amazonaws.com')).toThrow(
      'network is blocked',
    );
    httpsRequest.mockClear();
  });

  it('T-AI-07 leaves no AWS_* variable in the environment', () => {
    // eslint-disable-next-line no-restricted-properties -- test: proves the guard removed every AWS_* variable
    expect(Object.keys(process.env).filter((n) => n.startsWith('AWS_'))).toEqual([]);
  });
});

describe('T-AI-07 the Converse request', () => {
  it('T-AI-07 sends system, messages, inference settings and one forced tool', async () => {
    const { bedrock, provider } = setup();
    bedrock.on(ConverseCommand).resolves(toolReply());
    await provider.generateStructured(
      request({
        messages: [
          { role: 'user', content: 'first' },
          { role: 'assistant', content: '{"a":1}' },
          { role: 'user', content: 'second' },
        ],
      }),
    );
    expect(bedrock.commandCalls(ConverseCommand)).toHaveLength(1);
    expect(bedrock.commandCalls(ConverseCommand)[0]?.args[0].input).toEqual({
      modelId: MODEL,
      system: [{ text: 'You are a test.' }],
      messages: [
        { role: 'user', content: [{ text: 'first' }] },
        { role: 'assistant', content: [{ text: '{"a":1}' }] },
        { role: 'user', content: [{ text: 'second' }] },
      ],
      inferenceConfig: { maxTokens: 2000, temperature: 0 },
      toolConfig: {
        tools: [
          {
            toolSpec: {
              name: 'submit_environment_proposal',
              description: 'Submit the drafted environment proposal.',
              inputSchema: { json: { type: 'object', properties: { summary: { type: 'string' } } } },
            },
          },
        ],
        toolChoice: { tool: { name: 'submit_environment_proposal' } },
      },
    });
  });

  it('T-AI-07 forces the diagnosis tool for a diagnosis request', async () => {
    const { bedrock, provider } = setup();
    bedrock.on(ConverseCommand).resolves(
      toolReply({
        output: {
          message: {
            role: 'assistant',
            content: [{ toolUse: { toolUseId: 't', name: 'submit_diagnosis', input: { summary: 'd' } } }],
          },
        },
      }),
    );
    const res = await provider.generateStructured(request({ toolName: 'submit_diagnosis' }));
    expect(res.output).toEqual({ summary: 'd' });
    const toolConfig = bedrock.commandCalls(ConverseCommand)[0]?.args[0].input.toolConfig;
    expect(toolConfig?.toolChoice).toEqual({ tool: { name: 'submit_diagnosis' } });
  });

  it('T-AI-07 identifies as bedrock with the configured model id and no hard-coded default', () => {
    const { provider } = setup();
    expect(provider.id).toBe('bedrock');
    expect(provider.modelId).toBe(MODEL);
  });
});

describe('T-AI-07 the response', () => {
  it('T-AI-07 returns the tool input, the reported usage and latency, and stopReason tool_use', async () => {
    const { bedrock, provider } = setup();
    bedrock.on(ConverseCommand).resolves(toolReply());
    expect(await provider.generateStructured(request())).toEqual({
      output: { summary: 'ok' },
      usage: { inputTokens: 120, outputTokens: 30 },
      latencyMs: 456,
      stopReason: 'tool_use',
    });
  });

  it('T-AI-07 takes the first tool-use block and skips text blocks before it', async () => {
    const { bedrock, provider } = setup();
    bedrock.on(ConverseCommand).resolves(
      toolReply({
        output: {
          message: {
            role: 'assistant',
            content: [
              { text: 'thinking' },
              { toolUse: { toolUseId: 'a', name: 'submit_environment_proposal', input: { n: 1 } } },
              { toolUse: { toolUseId: 'b', name: 'submit_environment_proposal', input: { n: 2 } } },
            ],
          },
        },
      }),
    );
    expect((await provider.generateStructured(request())).output).toEqual({ n: 1 });
  });

  it('T-AI-07 measures the latency when the response has no metrics', async () => {
    const { bedrock, provider } = setup();
    bedrock.on(ConverseCommand).resolves(toolReply({ metrics: undefined }));
    const res = await provider.generateStructured(request());
    expect(Number.isInteger(res.latencyMs)).toBe(true);
    expect(res.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('T-AI-07 falls back to the token estimate when the response has no usage', async () => {
    const { bedrock, provider } = setup();
    bedrock.on(ConverseCommand).resolves(toolReply({ usage: undefined }));
    const res = await provider.generateStructured(request());
    // system 15 chars + message 5 chars = 20 chars; output {"summary":"ok"} = 16 chars.
    expect(res.usage).toEqual({ inputTokens: Math.ceil(20 / 3.5), outputTokens: Math.ceil(16 / 3.5) });
  });

  it.each([
    ['end_turn', 'end_turn'],
    ['stop_sequence', 'other'],
    ['guardrail_intervened', 'other'],
    ['content_filtered', 'other'],
    ['something_new', 'other'],
  ])('T-AI-07 maps stopReason %s to %s', async (from, to) => {
    const { bedrock, provider } = setup();
    bedrock
      .on(ConverseCommand)
      .resolves(toolReply({ stopReason: from as ConverseCommandOutput['stopReason'] }));
    expect((await provider.generateStructured(request())).stopReason).toBe(to);
  });

  it('T-AI-07 answers invalid_response for text with no tool use', async () => {
    const { bedrock, provider } = setup();
    bedrock.on(ConverseCommand).resolves(
      toolReply({
        stopReason: 'end_turn',
        output: { message: { role: 'assistant', content: [{ text: 'I cannot do that.' }] } },
      }),
    );
    await expect(provider.generateStructured(request())).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('T-AI-07 answers invalid_response when the tool name is not the forced tool', async () => {
    const { bedrock, provider } = setup();
    bedrock.on(ConverseCommand).resolves(
      toolReply({
        output: {
          message: {
            role: 'assistant',
            content: [{ toolUse: { toolUseId: 't', name: 'submit_diagnosis', input: { summary: 'x' } } }],
          },
        },
      }),
    );
    await expect(provider.generateStructured(request())).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('T-AI-07 answers invalid_response for max_tokens even when a partial tool input is present', async () => {
    const { bedrock, provider } = setup();
    bedrock.on(ConverseCommand).resolves(toolReply({ stopReason: 'max_tokens' }));
    await expect(provider.generateStructured(request())).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('T-AI-07 answers invalid_response for an empty message', async () => {
    const { bedrock, provider } = setup();
    bedrock.on(ConverseCommand).resolves(toolReply({ output: undefined }));
    await expect(provider.generateStructured(request())).rejects.toMatchObject({ code: 'invalid_response' });
  });
});

describe('T-AI-07 the timeout and the abort signal', () => {
  const slow = (ms: number, value: ConverseCommandOutput) => () =>
    new Promise<ConverseCommandOutput>((resolve) => {
      setTimeout(() => {
        resolve(value);
      }, ms);
    });

  it('T-AI-07 times out a slow call after request.timeoutMs, whatever the client does with the signal', async () => {
    const { bedrock, provider } = setup();
    bedrock.on(ConverseCommand).callsFake(slow(600, toolReply()));
    const started = Date.now();
    await expect(provider.generateStructured(request({ timeoutMs: 30 }))).rejects.toMatchObject({
      code: 'timeout',
    });
    expect(Date.now() - started).toBeLessThan(400);
  });

  it('T-AI-07 uses cfg.timeoutMs only when the request has no timeoutMs', async () => {
    const { bedrock, provider } = setup({ timeoutMs: 30 });
    bedrock.on(ConverseCommand).callsFake(slow(300, toolReply()));
    const withoutTimeout = { ...request() } as Partial<StructuredRequest>;
    delete withoutTimeout.timeoutMs;
    await expect(provider.generateStructured(withoutTimeout as StructuredRequest)).rejects.toMatchObject({
      code: 'timeout',
    });
  });

  it('T-AI-07 ignores cfg.timeoutMs when the request has its own timeoutMs', async () => {
    const { bedrock, provider } = setup({ timeoutMs: 10 });
    bedrock.on(ConverseCommand).callsFake(slow(80, toolReply()));
    const res = await provider.generateStructured(request({ timeoutMs: 1000 }));
    expect(res.stopReason).toBe('tool_use');
  });

  it('T-AI-07 answers timeout when the caller aborts during the call', async () => {
    const { bedrock, provider } = setup();
    bedrock.on(ConverseCommand).callsFake(slow(600, toolReply()));
    const controller = new AbortController();
    const pending = provider.generateStructured(request({ signal: controller.signal }));
    setTimeout(() => {
      controller.abort();
    }, 20);
    await expect(pending).rejects.toMatchObject({ code: 'timeout' });
  });

  it('T-AI-07 answers timeout without sending when the signal is already aborted', async () => {
    const { bedrock, provider } = setup();
    bedrock.on(ConverseCommand).resolves(toolReply());
    const controller = new AbortController();
    controller.abort();
    await expect(provider.generateStructured(request({ signal: controller.signal }))).rejects.toMatchObject({
      code: 'timeout',
    });
    expect(bedrock.commandCalls(ConverseCommand)).toHaveLength(0);
  });

  it('T-AI-07 leaves no timer behind after a success, a failure and a timeout', async () => {
    vi.useFakeTimers();
    try {
      const { bedrock, provider } = setup();
      bedrock.on(ConverseCommand).resolves(toolReply());
      await provider.generateStructured(request());
      expect(vi.getTimerCount()).toBe(0);

      bedrock.on(ConverseCommand).rejects(new Error('boom'));
      await expect(provider.generateStructured(request())).rejects.toMatchObject({ code: 'unavailable' });
      expect(vi.getTimerCount()).toBe(0);

      bedrock.on(ConverseCommand).callsFake(() => new Promise<never>(() => undefined));
      const pending = provider.generateStructured(request({ timeoutMs: 50 }));
      const settled = expect(pending).rejects.toMatchObject({ code: 'timeout' });
      await vi.advanceTimersByTimeAsync(60);
      await settled;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('T-AI-07 removes its listener from the caller signal when the call ends', async () => {
    const { bedrock, provider } = setup();
    bedrock.on(ConverseCommand).resolves(toolReply());
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    await provider.generateStructured(request({ signal: controller.signal }));
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});
