import { AiProviderError } from '../errors.js';
import type {
  ArchitectContext,
  MockResponseTable,
  ModelProvider,
  StructuredRequest,
  StructuredResponse,
} from '../provider.js';
import { estimateTokens } from '../tokens.js';
import { mockArchitectOutput, mockDiagnosisOutput } from './rules.js';

/**
 * The deterministic mock provider: free, offline, and the default for local runs and CI (ADR-0012). A request whose
 * `caseKey` is in the canned table gets that output as it is (it may be invalid on purpose). Any other request goes
 * through the rule-based generators. Latency is 0 ms.
 */

const EMPTY_CONTEXT: ArchitectContext = {
  targets: [],
  limits: { maxComponents: 6, ttlHours: { min: 1, max: 72 }, sizes: [], componentTypes: [], outputs: {} },
  analysis: null,
  baseSpecYaml: null,
  secretNames: [],
};

/**
 * The text between `<name>` and its closing tag. The first opening tag starts the match. For `user_request` the
 * last closing tag ends it, so a request that mentions the closing tag is kept whole; the others end at the first.
 */
function tagContent(text: string, name: string, lastClose: boolean): string | null {
  const open = `<${name}>`;
  const close = `</${name}>`;
  const start = text.indexOf(open);
  if (start === -1) return null;
  const from = start + open.length;
  const end = lastClose ? text.lastIndexOf(close) : text.indexOf(close, from);
  return end < from ? null : text.slice(from, end);
}

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function asContext(value: unknown): ArchitectContext {
  return typeof value === 'object' && value !== null && Array.isArray((value as ArchitectContext).targets)
    ? (value as ArchitectContext)
    : EMPTY_CONTEXT;
}

function architectOutput(content: string): unknown {
  const tagged = tagContent(content, 'user_request', true);
  // Without tags the whole message is the request and there is no context.
  if (tagged === null) return mockArchitectOutput(content, EMPTY_CONTEXT);
  return mockArchitectOutput(tagged, asContext(parseJson(tagContent(content, 'context', false))));
}

function diagnosticsOutput(content: string): unknown {
  const tagged = tagContent(content, 'input', true);
  return mockDiagnosisOutput(parseJson(tagged ?? content));
}

export function createMockProvider(responses: MockResponseTable): ModelProvider {
  return {
    id: 'mock',
    modelId: null,
    generateStructured(req: StructuredRequest): Promise<StructuredResponse> {
      if (req.signal?.aborted === true) {
        return Promise.reject(new AiProviderError('timeout', 'The request was aborted.'));
      }
      const key = req.metadata.caseKey;
      const canned = Object.hasOwn(responses, key);
      // The first user message is the original request; later ones are repair rounds.
      const content = req.messages.find((m) => m.role === 'user')?.content ?? '';
      const output = canned
        ? responses[key]
        : req.metadata.feature === 'architect'
          ? architectOutput(content)
          : diagnosticsOutput(content);

      const inputChars = req.system.length + req.messages.reduce((n, m) => n + m.content.length, 0);
      // JSON.stringify gives undefined for undefined (a canned entry may hold it), which counts as no output text.
      const outputText = JSON.stringify(output) as string | undefined;
      const outputChars = outputText?.length ?? 0;
      return Promise.resolve({
        output,
        usage: { inputTokens: estimateTokens(inputChars), outputTokens: estimateTokens(outputChars) },
        latencyMs: 0,
        stopReason: 'tool_use',
      });
    },
  };
}
