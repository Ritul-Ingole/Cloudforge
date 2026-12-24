import type { ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime';
import type { StructuredRequest, StructuredResponse } from '../provider.js';
import { estimateTokens } from '../tokens.js';
import { invalidResponse } from './map-errors.js';

/**
 * Reads a Converse response (AI.md section 3): the `input` of the first `toolUse` block is the output. A response
 * without a tool call, with another tool name, or cut off by `max_tokens` is `invalid_response`, which the pipeline may
 * repair.
 */

function stopReasonOf(reason: string | undefined): StructuredResponse['stopReason'] {
  switch (reason) {
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
      return 'max_tokens';
    case 'end_turn':
      return 'end_turn';
    default:
      return 'other';
  }
}

export function extractResponse(
  res: ConverseCommandOutput,
  req: Pick<StructuredRequest, 'system' | 'messages' | 'toolName'>,
  measuredLatencyMs: number,
): StructuredResponse {
  const stopReason = stopReasonOf(res.stopReason);
  if (stopReason === 'max_tokens') throw invalidResponse();

  const blocks = res.output?.message?.content ?? [];
  const toolUse = blocks.map((b) => b.toolUse).find((t) => t !== undefined);
  if (toolUse?.name !== req.toolName) throw invalidResponse();
  const output: unknown = toolUse.input;

  const inputChars = req.system.length + req.messages.reduce((n, m) => n + m.content.length, 0);
  const text = JSON.stringify(output) as string | undefined;
  const usage = res.usage;
  return {
    output,
    usage: {
      inputTokens: typeof usage?.inputTokens === 'number' ? usage.inputTokens : estimateTokens(inputChars),
      outputTokens:
        typeof usage?.outputTokens === 'number' ? usage.outputTokens : estimateTokens(text?.length ?? 0),
    },
    latencyMs: typeof res.metrics?.latencyMs === 'number' ? res.metrics.latencyMs : measuredLatencyMs,
    stopReason,
  };
}
