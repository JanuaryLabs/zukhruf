# Batch

Many AI SDK text requests sent together, and one result for each request. The words below have one meaning each in the documents of this package.

## Language

**Request**:
One AI SDK text request: its own `id`, prompt or messages, and settings, and its own `model` and `providerOptions` when they differ from the batch's. It has no tools.
_Avoid_: Job, task, call

**Result**:
The AI SDK's batch item for one request, keyed by its `id`: succeeded (with an output or an output error), failed, cancelled or expired.
_Avoid_: Response, answer

**Batch**:
How many requests travel, and the model and provider options that a request without its own goes to. A batch knows nothing of what the requests ask.
_Avoid_: Sender, grading, driver, queue

**Provider batch**:
A batch that the provider runs through its batch API, at its batch price, within its batch window.
_Avoid_: Async batch, offline batch

**Local batch**:
A batch that runs each request as its own call from this process, a limited number at once, at the full price.
_Avoid_: Fallback, emulated batch, live batch

**Reference**:
The file that holds a running provider batch and the sha256 of its requests (with the batch's model and provider options filled in) and output, so that a new process can attach to the same batch.
_Avoid_: Checkpoint, state file, handle

**Output**:
The AI SDK structured output that every request of one send answers in.
_Avoid_: Schema, format

**Output error**:
Why a succeeded result has no output: its reply does not fit the output, or it ended with no text.
_Avoid_: Parse error, invalid result

**Cost**:
What one succeeded result cost, in US dollars: genai-prices' `input_price`, `output_price` and `total_price` of its model and usage, at the batch price for a provider batch and the standard price for a local batch. `ModelPrices` gives the same cost for a call made outside any batch (`new ModelPrices({})`, the standard price), and prices an embedding's `{ tokens }` as input tokens.
_Avoid_: Price (the rate per token, not the amount)

**Estimate**:
What a send of the same requests would pay, known before the send: counted, resumed or uncounted ([ADR 0010](./docs/adr/0010-a-batch-estimates-a-send-from-the-providers-own-token-count-and-its-price.md)).
_Avoid_: Quote, forecast, budget (the host's limit, not the package's)

**Token counter**:
The provider's own count of a request's input tokens, through its count endpoint (Anthropic's `POST /v1/messages/count_tokens`), and the most output tokens the request lets the model give. The host gives one to a batch. The package never counts tokens itself.
_Avoid_: Tokenizer, token estimator

**Counted**:
An estimate with the summed input tokens, the summed most output tokens, and the cost from no output (low) up to the most output (high) of each request.
_Avoid_: Priced, exact

**Resumed**:
An estimate of a provider batch whose reference holds a batch of the same requests. A send attaches to that batch, so nothing new is paid.
_Avoid_: Cached, paid

**Uncounted**:
An estimate of a batch with no token counter: the cost is not known.
_Avoid_: Unknown, free
