import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';

/** The usage that a mock language model reports: one input and one output token. */
export const usage = {
  inputTokens: {
    total: 1,
    noCache: undefined,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: undefined, reasoning: undefined },
};

/** The parts of a model's stream that gives `text` in one delta and finishes. */
export function streamParts(text: string): LanguageModelV4StreamPart[] {
  return [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: text },
    { type: 'text-end', id: 't' },
    {
      type: 'finish',
      usage,
      finishReason: { unified: 'stop', raw: undefined },
    },
  ];
}

/**
 * Reads a streamText call to its end, as a caller of the stream does: an error
 * part throws its error.
 */
export async function readStream(
  stream: AsyncIterable<{ type: string; text?: string; error?: unknown }>,
): Promise<string> {
  let text = '';
  for await (const part of stream) {
    if (part.type === 'error') throw part.error;
    if (part.type === 'text-delta') text += part.text ?? '';
  }
  return text;
}
