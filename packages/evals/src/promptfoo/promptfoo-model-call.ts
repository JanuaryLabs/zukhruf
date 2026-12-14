import type { Calls, ModelCall, Usage } from '../scoring/run-log.ts';
import { PromptfooCall } from './promptfoo-call.ts';
import type { PromptfooResult } from './promptfoo-samples.ts';

// The part of a row whose provider calls a model (ADR 0012, ADR 0018): its
// call, the call of PromptfooCall with the model the host asked for, the
// model the response named and the usage, and that call as the one model
// call of the answer. promptfoo 0.126.0 keeps no response model on a chat row
// (its OpenRouter and OpenAI chat providers return none), so the host reads
// both models from where its own provider and config write them.
export class PromptfooModelCall {
  readonly #call = new PromptfooCall();
  readonly #requestModel: (result: PromptfooResult) => string;
  readonly #responseModel: (result: PromptfooResult) => string | undefined;

  constructor(readers: {
    readonly requestModel: (result: PromptfooResult) => string;
    readonly responseModel: (result: PromptfooResult) => string | undefined;
  }) {
    this.#requestModel = readers.requestModel;
    this.#responseModel = readers.responseModel;
  }

  from(result: PromptfooResult): Calls<ModelCall> {
    const made: ModelCall = {
      ...this.#call.from(result).call,
      requestModel: this.#requestModel(result),
      responseModel: this.#responseModel(result),
      usage: PromptfooModelCall.#usage(result),
    };
    // Each side narrows the call, so a replayed answer lists only its replay.
    return made.replayed
      ? { call: made, calls: [made] }
      : { call: made, calls: [made] };
  }

  // The usage of the call that gave the answer. A row with no tokens and no
  // cost has no usage: promptfoo fills the tokens with 0 when a provider
  // measured none, and a replayed row whose harness kept no usage counts the
  // whole answer under `cached` (ADR 0009, point 6).
  static #usage(result: PromptfooResult): Usage | undefined {
    const tokens = result.tokenUsage;
    if (tokens === undefined) return undefined;
    const input = tokens.prompt ?? 0;
    const output = tokens.completion ?? 0;
    const hasCost = result.cost !== undefined && result.cost > 0;
    if (input === 0 && output === 0 && !hasCost) return undefined;
    return {
      input,
      output,
      cachedInput: tokens.completionDetails?.cacheReadInputTokens ?? 0,
      cost: result.cost,
    };
  }
}
