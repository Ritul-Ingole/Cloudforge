import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { mockClient } from 'aws-sdk-client-mock';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { AiProviderError, createBedrockProvider } from '../../src/index.js';
import type { AiProviderErrorCode, StructuredRequest } from '../../src/index.js';
import { BedrockProviderError, mapBedrockError } from '../../src/bedrock/map-errors.js';
import './guard.js';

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

const ARN = 'arn:aws:iam::123456789012:role/cloudforge-secret-role';
const ACCOUNT = '123456789012';

/** An SDK-shaped error: a name, a message that leaks identifiers, and response metadata. */
function sdkError(name: string, status = 400): Error {
  return Object.assign(new Error(`User ${ARN} in account ${ACCOUNT} is not authorized: prompt text here`), {
    name,
    $metadata: { httpStatusCode: status, requestId: 'req-0123-abcd' },
  });
}

async function fail(error: unknown): Promise<unknown> {
  const client = new BedrockRuntimeClient({ region: 'ap-south-1', maxAttempts: 1 });
  mockClient(client)
    .on(ConverseCommand)
    .rejects(error as Error);
  const provider = createBedrockProvider({ region: 'ap-south-1', modelId: 'm', client });
  return provider.generateStructured(request).then(
    () => {
      throw new Error('expected a rejection');
    },
    (err: unknown) => err,
  );
}

const TABLE: [string, AiProviderErrorCode][] = [
  ['ThrottlingException', 'throttled'],
  ['ServiceQuotaExceededException', 'throttled'],
  ['ModelNotReadyException', 'throttled'],
  ['ModelTimeoutException', 'timeout'],
  ['TimeoutError', 'timeout'],
  ['AbortError', 'timeout'],
  ['AccessDeniedException', 'auth'],
  ['UnrecognizedClientException', 'auth'],
  ['ExpiredTokenException', 'auth'],
  ['CredentialsProviderError', 'auth'],
  ['TokenProviderError', 'auth'],
  ['ValidationException', 'unavailable'],
  ['ServiceUnavailableException', 'unavailable'],
  ['InternalServerException', 'unavailable'],
  ['ResourceNotFoundException', 'unavailable'],
  ['ModelErrorException', 'unavailable'],
  ['SomethingTheSdkAddedLater', 'unavailable'],
];

describe('T-AI-07 error mapping', () => {
  it.each(TABLE)('T-AI-07 maps %s to %s', async (name, code) => {
    const err = await fail(sdkError(name, 429));
    expect(err).toBeInstanceOf(AiProviderError);
    expect(err).toBeInstanceOf(BedrockProviderError);
    expect(err).toMatchObject({ code, sdkName: name, httpStatus: 429, requestId: 'req-0123-abcd' });
  });

  it('T-AI-07 maps ValidationException to unavailable, as AI.md section 3 says, not to invalid_response', async () => {
    expect(await fail(sdkError('ValidationException'))).toMatchObject({ code: 'unavailable' });
  });

  it('T-AI-07 maps a network failure with no SDK name to unavailable', async () => {
    const reset = Object.assign(new TypeError('read ECONNRESET to 10.0.0.1'), { code: 'ECONNRESET' });
    expect(await fail(reset)).toMatchObject({ code: 'unavailable', sdkName: 'TypeError' });
  });

  it('T-AI-07 maps a thrown string or null to unavailable with the name Unknown', () => {
    expect(mapBedrockError('plain string')).toMatchObject({ code: 'unavailable', sdkName: 'Unknown' });
    expect(mapBedrockError(null)).toMatchObject({
      code: 'unavailable',
      sdkName: 'Unknown',
      httpStatus: null,
    });
  });

  it('T-AI-07 keeps a fixed message per code', async () => {
    const throttled = await fail(sdkError('ThrottlingException'));
    const other = await fail(sdkError('ServiceQuotaExceededException'));
    expect((throttled as Error).message).toBe((other as Error).message);
    expect((throttled as Error).message).toBe('The model provider throttled the request.');
  });
});

describe('T-AI-07 error hygiene', () => {
  it('T-AI-07 never carries the SDK message, a role ARN or an account id', async () => {
    const err = (await fail(sdkError('AccessDeniedException', 403))) as Error;
    const shown = [
      err.message,
      String(err),
      err.stack ?? '',
      JSON.stringify(err),
      inspect(err, { depth: 6, showHidden: true }),
      JSON.stringify(
        Object.getOwnPropertyNames(err).map((n) => String((err as unknown as Record<string, unknown>)[n])),
      ),
    ].join('\n');
    for (const secret of [ARN, ACCOUNT, 'prompt text here', 'is not authorized']) {
      expect(shown).not.toContain(secret);
    }
  });

  it('T-AI-07 attaches no cause', async () => {
    const err = (await fail(sdkError('AccessDeniedException'))) as Error;
    expect(err.cause).toBeUndefined();
    expect(Object.hasOwn(err, 'cause')).toBe(false);
  });

  it('T-AI-07 drops an error name or request id that does not look safe', () => {
    const odd = Object.assign(new Error('x'), {
      name: `Bad ${ARN}`,
      $metadata: { httpStatusCode: 500, requestId: `id ${ACCOUNT} with spaces` },
    });
    const mapped = mapBedrockError(odd);
    expect(mapped.sdkName).toBe('Unknown');
    expect(mapped.requestId).toBeNull();
    expect(mapped.httpStatus).toBe(500);
    expect(inspect(mapped, { depth: 6 })).not.toContain(ACCOUNT);
  });
});
