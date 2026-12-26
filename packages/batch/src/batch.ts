import type { ModelPriceCalculationResult } from '@pydantic/genai-prices';
import type {
  Experimental_TextBatchItemResult,
  Experimental_TextBatchRequest,
  LanguageModel,
  Output,
  ToolSet,
} from 'ai';

// One AI SDK text request as it travels, with its model, and no tools: a
// provider batch never runs a tool, so a batch carries none. The omit runs on
// each member of the request's union (a prompt, or messages), so both stay.
export type ModelRequest = Experimental_TextBatchRequest extends infer Request
  ? Request extends unknown
    ? Omit<Request, 'tools' | 'toolChoice' | 'toolOrder' | 'toolsContext'>
    : never
  : never;

// The AI SDK's provider options, which the ai package does not export by
// name.
export type ProviderOptions = NonNullable<ModelRequest['providerOptions']>;

// One request as the caller writes it: a request with no model goes to the
// batch's model, and one with no providerOptions takes the batch's.
export type BatchRequest = ModelRequest extends infer Request
  ? Request extends ModelRequest
    ? Omit<Request, 'model'> & { readonly model?: string }
    : never
  : never;

// What a batch sends: the requests, and the one structured output that each
// reply answers in (Output.text() for plain text), as startBatch takes them.
export type BatchOptions = {
  readonly requests: readonly BatchRequest[];
  readonly output: Output.Output<unknown>;
  readonly signal: AbortSignal | undefined;
};

// What a paid reply cost in US dollars, from genai-prices (ADR 0009), or why
// that is not known: genai-prices refused its usage, or the usage has no count
// of the input or the output tokens. It has the form of the AI SDK's output
// and outputError, so a caller checks costError before it reads the cost.
export type Cost =
  | {
      readonly cost: ModelPriceCalculationResult;
      readonly costError?: undefined;
    }
  | {
      readonly cost?: undefined;
      readonly costError: { readonly message: string; readonly type: string };
    };

// One result for each request, keyed by the request's id, in the order the
// results arrive: the AI SDK's own batch item, succeeded (with its output, or
// the outputError of a reply that does not fit the output or whose Output
// threw), failed, cancelled or expired. The output is unknown: the caller
// narrows it with its own schema where it reads it. A succeeded item also
// carries its cost or its costError; the other items carry neither.
export type BatchResult =
  Experimental_TextBatchItemResult<
    ToolSet,
    Output.Output<unknown>
  > extends infer Item
    ? Item extends { readonly status: 'succeeded' }
      ? Item & Cost
      : Item
    : never;

// What a local batch needs of a provider: the language model of an id, whose
// provider and model id name its price. Any AI SDK provider has it. A bare
// model id, which the AI SDK would send to the Vercel AI Gateway, names no
// provider to price, so it is not one.
export type LanguageModelProvider = {
  languageModel(modelId: string): Exclude<LanguageModel, string>;
};

// What a send of the same options would pay, known before it (ADR 0010):
// counted, with the input tokens that the provider's count endpoint gives
// for the requests, and their cost from no output (low) up to each
// request's max output (high); resumed, when a saved batch of the same
// requests runs already, so nothing new is paid; or uncounted, when the
// batch has no token counter, so the cost is not known. attempts is the
// most batches, or rounds of calls, that the send can start: a failover
// can run every request once on each of its routes (ADR 0012), and high
// prices that worst case.
export type BatchEstimate =
  | {
      readonly status: 'counted';
      readonly requests: number;
      readonly inputTokens: number;
      readonly maxOutputTokens: number;
      readonly attempts: number;
      readonly cost: {
        readonly low: ModelPriceCalculationResult;
        readonly high: ModelPriceCalculationResult;
      };
    }
  | { readonly status: 'resumed'; readonly requests: number }
  | {
      readonly status: 'uncounted';
      readonly requests: number;
      readonly attempts: number;
    };

// The tokens of one request as its provider counts them: its input, and the
// most output that the request lets the model give.
export type TokenCount = {
  readonly inputTokens: number;
  readonly maxOutputTokens: number;
};

// Counts the tokens of requests through one provider's own count endpoint,
// the way that provider gets them (Strategy, one for each provider). It
// gives one count for each request, keyed by the request's id.
export interface TokenCounter {
  count(options: {
    readonly requests: readonly ModelRequest[];
    readonly output: Output.Output<unknown>;
    readonly signal: AbortSignal | undefined;
  }): Promise<ReadonlyMap<string, TokenCount>>;
}

// How many requests travel (Strategy): through a provider's batch API, or
// one call each from here. A batch knows nothing of what the requests ask.
export interface Batch {
  send(options: BatchOptions): AsyncIterable<BatchResult>;
  estimate(options: BatchOptions): Promise<BatchEstimate>;
}
