import type {
  LanguageModelV4Content,
  LanguageModelV4GenerateResult,
  LanguageModelV4Middleware,
  LanguageModelV4Reasoning,
  LanguageModelV4ResponseMetadata,
  LanguageModelV4StreamResult,
  LanguageModelV4Text,
} from '@ai-sdk/provider';

// Folds the parts as the step of `streamText` of ai 7.1.3 records its content
// (`dist/index.js:5745-5832`), the inverse of `simulateStreamingMiddleware`.
async function fold({
  stream,
  request,
  response,
}: LanguageModelV4StreamResult): Promise<LanguageModelV4GenerateResult> {
  const content: LanguageModelV4Content[] = [];
  const texts = new Map<string, LanguageModelV4Text>();
  const reasonings = new Map<string, LanguageModelV4Reasoning>();
  let warnings: LanguageModelV4GenerateResult['warnings'] = [];
  let metadata: LanguageModelV4ResponseMetadata | undefined;
  let finish:
    | Pick<
        LanguageModelV4GenerateResult,
        'usage' | 'finishReason' | 'providerMetadata'
      >
    | undefined;

  for await (const part of stream) {
    switch (part.type) {
      case 'stream-start':
        warnings = part.warnings;
        break;
      case 'response-metadata': {
        const { type, ...fields } = part;
        metadata = { ...metadata, ...fields };
        break;
      }
      case 'text-start': {
        const text: LanguageModelV4Text = {
          type: 'text',
          text: '',
          ...(part.providerMetadata !== undefined && {
            providerMetadata: part.providerMetadata,
          }),
        };
        texts.set(part.id, text);
        content.push(text);
        break;
      }
      case 'text-delta':
      case 'text-end': {
        const text = texts.get(part.id);
        if (text === undefined)
          throw new Error(`The stream has no text part ${part.id}.`);
        if (part.type === 'text-delta') text.text += part.delta;
        if (part.providerMetadata !== undefined)
          text.providerMetadata = part.providerMetadata;
        if (part.type === 'text-end') {
          if (part.citations !== undefined) text.citations = part.citations;
          texts.delete(part.id);
        }
        break;
      }
      case 'reasoning-start': {
        const reasoning: LanguageModelV4Reasoning = {
          type: 'reasoning',
          text: '',
          ...(part.providerMetadata !== undefined && {
            providerMetadata: part.providerMetadata,
          }),
        };
        reasonings.set(part.id, reasoning);
        content.push(reasoning);
        break;
      }
      case 'reasoning-delta':
      case 'reasoning-end': {
        const reasoning = reasonings.get(part.id);
        if (reasoning === undefined)
          throw new Error(`The stream has no reasoning part ${part.id}.`);
        if (part.type === 'reasoning-delta') reasoning.text += part.delta;
        if (part.providerMetadata !== undefined)
          reasoning.providerMetadata = part.providerMetadata;
        if (part.type === 'reasoning-end') reasonings.delete(part.id);
        break;
      }
      case 'tool-result':
        // A preliminary result is a step of the tool, not its result.
        if (part.preliminary !== true) content.push(part);
        break;
      case 'tool-call':
      case 'tool-approval-request':
      case 'file':
      case 'reasoning-file':
      case 'source':
      case 'custom':
        content.push(part);
        break;
      case 'finish': {
        const { type, ...fields } = part;
        finish = fields;
        break;
      }
      case 'error':
        // As it is, so the retry of `generateText` still reads an
        // `APICallError` that is retryable.
        throw part.error;
      // The tool call that follows its input parts holds the whole input.
      case 'tool-input-start':
      case 'tool-input-delta':
      case 'tool-input-end':
      case 'ping':
      case 'raw':
        break;
    }
  }
  if (finish === undefined)
    throw new Error('The stream of the model ended without a finish part.');

  return {
    content,
    warnings,
    ...finish,
    ...(request !== undefined && { request }),
    ...((metadata !== undefined || response !== undefined) && {
      response: { ...metadata, ...response },
    }),
  };
}

/**
 * Answers each generate call from the stream of the model, for a model that
 * serves only streaming calls. The inverse of `simulateStreamingMiddleware` of
 * the AI SDK.
 */
export function generateFromStreamMiddleware(): LanguageModelV4Middleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: async ({ doStream }) => await fold(await doStream()),
  };
}
