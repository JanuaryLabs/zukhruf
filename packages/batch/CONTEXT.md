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

**Route**:
One batch API and the model it runs: the model and provider options that a request without its own goes to, and the token counter of that API. Its type says whether it has a counter: a `Route<TokenCounter>` counts ([ADR 0018](./docs/adr/0018-a-local-batch-shows-what-it-sends-and-a-route-keeps-the-type-of-its-counter.md)). A provider batch sends through one route or more, which may be of other providers and other models.
_Avoid_: Provider (the AI SDK's provider id, which a route's API carries), endpoint, lane

**Sending**:
How a provider batch uses its routes: wait for the end of one route's batch, or fail over from route to route in order when an attempt stalls, ends without answering some requests, or its route is refused; and what a send rejects with once its last route refused (`refused(last, earlier)`: WaitForEnd its route's own refusal, Failover a NoRouteStartedError of every refusal).
_Avoid_: Strategy, policy, mode

**Attempt**:
One provider batch that a send started on one route, with the ids of the requests it holds: running, stalled or ended. Only an ended attempt has results.
_Avoid_: Try, job, retry

**Stall**:
An attempt whose count of completed requests has not risen for the time that the stall rule gives. A rise of failed requests is no progress. A stalled attempt is not cancelled: it races its successor, and the first answer of each request is the one given. It holds no request back from the next route.
_Avoid_: Timeout, hang, deadline

**Failover**:
The sending that starts the next route, with every request that has no answer yet, when an attempt stalls or ends without answering some requests, or when a route is refused.
_Avoid_: Fallback, retry

**Refused**:
A route whose start failed with an error that proves that nothing started, such as a 404 for a model with no eligible endpoint, an overloaded provider's 503 or a refused connection ([ADR 0013](./docs/adr/0013-a-start-is-saved-before-its-provider-is-asked-and-an-unknown-start-is-never-sent-again.md)). No batch exists on it, so it is no attempt, nothing is paid and its entry leaves the reference. The progress event `refused` has the outcome `nothing-started`. A failover starts the same requests on the next route at once. Once the last route refused, the send waits for its attempts that still run; only with none does it reject with every refusal. The raw error of the provider decides whether a route refused; what a caller gets of it is what the exit makes of it ([ADR 0014](./docs/adr/0014-a-refusal-leaves-the-package-as-a-modelcallerror-and-the-route-choice-reads-the-raw-error.md)).
_Avoid_: Failed attempt, rejected batch

**Start**:
The one call that asks a route's provider to run a batch. Its entry is in the reference before the call, with the provider and model that are asked, and gets the batch after it.
_Avoid_: Launch, submit

**Unknown start**:
A start with no batch in the reference and no proof that nothing started: the process ended, the signal aborted or the answer was lost during the call. The signal's reason is never that proof, also when it is the refusal of another call. A batch may run and cost money, so no route starts until a person made sure that no process still sends with the reference, and then adds the batch to the entry or deletes the entry. The progress event `refused` has the outcome `unknown`.
_Avoid_: Orphan, failed start, lost batch

**Exit**:
The one step that each error of a send and of a token count passes when it leaves the package, in a rejection, a refusal or a progress event. The message of a failed result of a local batch passes it too, while the type and statusCode of that result stay those of the error. A failed model call leaves as a ModelCallError, any other error of the AI SDK and Node's error for a text that is no URL as a BatchSdkError with no request and no answer in it, and the signal's reason and a bug as they are ([ADR 0015](./docs/adr/0015-an-error-leaves-the-package-through-one-exit-and-an-ai-sdk-error-that-is-no-failed-model-call-leaves-as-a-batchsdkerror.md)).
_Avoid_: Error mapper, boundary, sanitizer

**Local batch**:
A batch that runs each request as its own call from this process, a limited number at once, at the full price. It shows what it sends as a route does: its model, its provider options and its token counter, and also its concurrency and how many times it sends a failed request again ([ADR 0018](./docs/adr/0018-a-local-batch-shows-what-it-sends-and-a-route-keeps-the-type-of-its-counter.md)).
_Avoid_: Fallback, emulated batch, live batch

**Reference**:
The file that holds every attempt of a send: its route, its batch, the ids it holds, the sha256 of those requests (with its route's model and provider options filled in) and output, and the time of its start. An entry with no batch is an unknown start, or one that a live send is making. It is there so that a new process can attach to the same batches.
_Avoid_: Checkpoint, state file, handle

**Output**:
The AI SDK structured output that every request of one send answers in.
_Avoid_: Schema, format

**Output error**:
Why a succeeded result has no output: its reply does not fit the output, the `Output` threw while it parsed the reply, or the reply ended with no text.
_Avoid_: Parse error, invalid result

**Cost**:
What one succeeded result cost, in US dollars: genai-prices' `input_price`, `output_price` and `total_price` of its model and usage, at the batch price for a provider batch and the standard price for a local batch. `ModelPrices` gives the same cost for a call made outside any batch (`new ModelPrices({})`, the standard price), and prices an embedding's `{ tokens }` as input tokens.
_Avoid_: Price (the rate per token, not the amount)

**Cost error**:
Why the cost of a succeeded result is not known: genai-prices refused its usage, or the usage has no count of the input or the output tokens. The result keeps its text, usage and output, and the send goes on. A sum of costs that leaves such a result out is not the full cost.
_Avoid_: Free, unknown price (a model that genai-prices has no price for, which is refused before it is paid)

**Estimate**:
What a send of the same requests would pay, known before the send: counted, resumed or uncounted, with the most attempts that the send can start ([ADR 0010](./docs/adr/0010-a-batch-estimates-a-send-from-the-providers-own-token-count-and-its-price.md)).
_Avoid_: Quote, forecast, budget (the host's limit, not the package's)

**Token counter**:
The provider's own count of a request's input tokens, through its count endpoint (Anthropic's `POST /v1/messages/count_tokens`), and the most output tokens the request lets the model give. The host gives one to each route, or to a local batch. The package never counts tokens itself.
_Avoid_: Tokenizer, token estimator

**Counted**:
An estimate with the summed input tokens, the summed most output tokens, and the cost from no output on the first route (low) up to the most output of each request on every route (high).
_Avoid_: Priced, exact

**Resumed**:
An estimate of a provider batch whose reference holds attempts of the same requests on the same routes. A send attaches to them, so nothing new is paid for them.
_Avoid_: Cached, paid

**Uncounted**:
An estimate of a batch with a route, or a local batch, with no token counter: the cost is not known.
_Avoid_: Unknown, free
