import type * as Sdk from '@aws-sdk/client-bedrock-runtime';
import type {
  BedrockRuntimeClient,
  ConverseCommandInput,
  ToolInputSchema,
} from '@aws-sdk/client-bedrock-runtime';
import type { ModelProvider, StructuredRequest, StructuredResponse } from '../provider.js';
import { extractResponse } from './extract.js';
import { BedrockProviderError, mapBedrockError } from './map-errors.js';

/**
 * The Bedrock Converse provider (AI.md section 3). The SDK is loaded by a dynamic `import()` on the first call, so
 * `mock` and `disabled` runs never load it and creating the provider makes no client and no network call. Credentials
 * come from the default AWS chain of the process (profile or SSO), never from this configuration.
 */

const DEFAULT_TIMEOUT_MS = 30_000;

const TOOL_DESCRIPTIONS: Readonly<Record<StructuredRequest['toolName'], string>> = {
  submit_environment_proposal: 'Submit the drafted environment proposal.',
  submit_diagnosis: 'Submit the diagnosis report.',
};

type ToolJson = Extract<ToolInputSchema, { json: unknown }>['json'];

export type BedrockProviderConfig = {
  region: string;
  modelId: string;
  /** Used only when the request carries no `timeoutMs`. */
  timeoutMs?: number;
  /** Tests pass a mocked client. Without it the SDK client is created on the first call. */
  client?: BedrockRuntimeClient;
};

/** The Converse request of AI.md section 3: system, messages, inference settings and one forced tool. */
function converseInput(modelId: string, req: StructuredRequest): ConverseCommandInput {
  return {
    modelId,
    system: [{ text: req.system }],
    messages: req.messages.map((m) => ({ role: m.role, content: [{ text: m.content }] })),
    inferenceConfig: { maxTokens: req.maxOutputTokens, temperature: 0 },
    toolConfig: {
      tools: [
        {
          toolSpec: {
            name: req.toolName,
            description: TOOL_DESCRIPTIONS[req.toolName],
            inputSchema: { json: req.jsonSchema as ToolJson },
          },
        },
      ],
      toolChoice: { tool: { name: req.toolName } },
    },
  };
}

const timeoutError = (): Error => Object.assign(new Error('timeout'), { name: 'TimeoutError' });

export function createBedrockProvider(cfg: BedrockProviderConfig): ModelProvider {
  let sdk: Promise<typeof Sdk> | null = null;
  let client: BedrockRuntimeClient | undefined = cfg.client;

  function loadSdk(): Promise<typeof Sdk> {
    sdk ??= import('@aws-sdk/client-bedrock-runtime');
    return sdk;
  }

  async function getClient(): Promise<BedrockRuntimeClient> {
    if (client !== undefined) return client;
    const { BedrockRuntimeClient: Client } = await loadSdk();
    // maxAttempts 1: the SDK does not retry. The pipeline owns the single repair round.
    client = new Client({ region: cfg.region, maxAttempts: 1 });
    return client;
  }

  return {
    id: 'bedrock',
    modelId: cfg.modelId,
    async generateStructured(req): Promise<StructuredResponse> {
      const requested = req.timeoutMs as number | undefined;
      const timeoutMs = requested ?? cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const abort = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onCallerAbort: (() => void) | undefined;
      const stopped = new Promise<never>((_resolve, reject) => {
        const stop = (): void => {
          abort.abort();
          reject(timeoutError());
        };
        if (req.signal?.aborted === true) {
          stop();
          return;
        }
        timer = setTimeout(stop, timeoutMs);
        onCallerAbort = stop;
        req.signal?.addEventListener('abort', stop, { once: true });
      });
      // The race below may end first; this keeps a late rejection from being reported as unhandled.
      stopped.catch(() => undefined);
      try {
        const { ConverseCommand } = await loadSdk();
        const bedrock = await getClient();
        // A caller that aborted before the send must not lose the race to an already-settled send.
        if (abort.signal.aborted) throw timeoutError();
        const started = Date.now();
        const sending = bedrock.send(new ConverseCommand(converseInput(cfg.modelId, req)), {
          abortSignal: abort.signal,
        });
        sending.catch(() => undefined);
        const res = await Promise.race([sending, stopped]);
        return extractResponse(res, req, Date.now() - started);
      } catch (err) {
        // Errors this module made (a response without a tool call) are already mapped.
        throw err instanceof BedrockProviderError ? err : mapBedrockError(err);
      } finally {
        clearTimeout(timer);
        if (onCallerAbort !== undefined) req.signal?.removeEventListener('abort', onCallerAbort);
      }
    },
  };
}
