import type {
  Experimental_TextBatchItemResult,
  Experimental_TextBatchRequest,
  Output,
  Provider,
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

// One result for each request, keyed by the request's id, in the order the
// results arrive: the AI SDK's own batch item, succeeded (with its output, or
// the outputError of a reply that does not fit the output), failed, cancelled
// or expired. The output is unknown: the caller narrows it with its own
// schema where it reads it.
export type BatchResult = Experimental_TextBatchItemResult<
  ToolSet,
  Output.Output<unknown>
>;

// What a local batch needs of a provider: the language model of an id. Any
// AI SDK provider has it.
export type LanguageModelProvider = Pick<Provider, 'languageModel'>;

// How many requests travel (Strategy): through a provider's batch API, or
// one call each from here. A batch knows nothing of what the requests ask.
export interface Batch {
  send(options: BatchOptions): AsyncIterable<BatchResult>;
}
