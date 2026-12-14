import type { LanguageModelV4Middleware } from '@ai-sdk/provider';
import { injectJsonInstructionIntoMessages } from '@ai-sdk/provider-utils';

/**
 * Writes the JSON instruction and the schema of a JSON call into its system
 * message, with the AI SDK's own text, as the Mistral provider does for a
 * model that does not read the schema of the response format.
 */
export function jsonInstructionMiddleware(): LanguageModelV4Middleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) =>
      params.responseFormat?.type === 'json'
        ? {
            ...params,
            prompt: injectJsonInstructionIntoMessages({
              messages: params.prompt,
              ...(params.responseFormat.schema !== undefined && {
                schema: params.responseFormat.schema,
              }),
            }),
          }
        : params,
  };
}
