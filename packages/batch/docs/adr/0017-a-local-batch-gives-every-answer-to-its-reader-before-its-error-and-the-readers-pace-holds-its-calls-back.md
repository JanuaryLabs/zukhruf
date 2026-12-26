# A local batch gives every answer to its reader before its error, and the reader's pace holds its calls back

Changed on 2026-12-26 (#10660), by a subagent of a capricious session, after the go of Ezz on the public shape on that day (condition #5599): a usage that genai-prices refuses stops nothing any more. Its result has a `costError`, the reader gets it, and the send goes on ([ADR 0003](./0003-both-batches-give-the-ai-sdks-batch-item.md)). So neither of the two inputs that the Consequences below name loses a paid answer now, and what the paragraph of 2026-12-25 (#10660) says of a refused usage is history. A provider that breaks the AI SDK's types, with no `usage` at all or a `timestamp` that is no `Date`, still loses its answer (#10729).

Changed on 2026-12-25 (#10290): a missing or refused key stops the send as a defect does. The reader gets every answer that waits, and then the send rejects with the `ModelCallError`. Take a concurrency of n. With a key that is refused from the start, at most n calls start before the first 401 comes back; later, at most n - 1 others are in flight. The calls in flight are aborted. So a 401 that comes whole after a stop is no failed result any more; the Decision below still holds for every other refusal. When the caller's abort came first, the send still rejects with the signal's reason. No first call is sent alone to test the key: that would hold back every good send by one call, to save at most n - 1 refusals that cost nothing. The tests fail with each of these mutants in `src/key-refused.ts`: no `not-configured`, no 401, a 402 or a 403 too, and every `refused`. They fail when either question to `keyRefused` in `src/local-call.ts` is gone.

Changed on 2026-12-25 (#10660), by a subagent of the capricious session 769dd6c7: of the two inputs that the Consequences below name for a paid answer that is not given, a host's own `Output` that throws is none any more. Its error is the `outputError` of that result, and the send goes on ([ADR 0003](./0003-both-batches-give-the-ai-sdks-batch-item.md)). A usage that genai-prices refuses still stops the send and loses that answer, because a succeeded result must have a `cost`. When nothing stopped the send before it, the send rejects with an error that names the request and has the error of genai-prices as its `cause`; a second such reply, or one after an abort, is lost with no name. A reply whose `timestamp` is an Invalid Date, for example of a server that gives `created` in microseconds, is given to the reader, and its `response` has the `id` and the `modelId` but no `timestamp`. A provider that breaks the AI SDK's types, with no `usage` or a `timestamp` that is no `Date`, still loses its answer, and that error names no request.

Status: Accepted 2026-12-25 (backlog #10289).

Decision-makers: a subagent of the capricious session 769dd6c7, from the sources and the probes below. The review of #10289 by another subagent of that session found the lost error of a `break` and the failed results of the calls that a stop cut.

`LocalBatch.send` gave a `ReadableStream` that it filled from the start and ended with `controller.error`. Each call is paid, and that stream lost paid answers in four ways. A probe with fake models counted them:

| How the send ended                                                     | Calls answered | Results read before |
| ---------------------------------------------------------------------- | -------------- | ------------------- |
| A `TypeError` in one call, while three answers waited                  | 4              | 1                   |
| The signal aborted at the third result of a slow reader (500 requests) | 124            | 4                   |
| The reader left the loop at its first result (50 requests, 4 at once)  | 33             | 1                   |
| Nobody read the results (50 requests)                                  | 50             | 0                   |

`controller.error` empties the queue of the stream. With no `cancel`, the calls went on after the reader left. With no `pull`, they ran at the full concurrency whatever the reader did. A reader that left at the last result could also end the process: the stream was closed twice, which is an unhandled rejection.

## Decision

`send` is an async generator, as `ProviderBatch.send` is. The works of one `ErrGroup` make the calls. The results and the end of the group come to the reader through one list, in the order they came.

- **Answers come before the error.** The group settles only when every work has settled ([ADR 0020 of `@zukhruf/async`](../../../async/docs/adr/0020-an-error-group-runs-inside-one-call-that-settles-only-when-every-work-has-settled.md)), so its end is last in the list, and the reader gets its error after every answer. p-map's `pMapIterable` (7.1.2, `index.js`, lines 465 to 519) and `map` of a Node.js `Readable` (26.15.0, `lib/internal/streams/operators.js`) put the error behind the results in one list too. This holds for a defect, an `UnknownPriceError` and the signal's reason. The error is the same object as before ([ADR 0015](./0015-an-error-leaves-the-package-through-one-exit-and-an-ai-sdk-error-that-is-no-failed-model-call-leaves-as-a-batchsdkerror.md)).
- **After a stop no new call starts, and the calls in flight are aborted.** A reply that still comes from one of them is given to the reader too. A call that the stop cut has no answer, so it gives no result, also when the AI SDK names it a failure ("Failed to process successful response", status 200): `leaving(error, signal)` gives the signal's reason for it. A refusal that comes whole after the stop has no such reason below it and is still a failed result. A refusal whose body the stop cut, or that is itself the reason, gives no result, and it costs nothing. An answer that came whole is given, also when the abort ended the check of its output. When the AI SDK was to send the refused call again, the abort ends that wait, and the call gives no result.
- **The reader's pace holds the calls back.** A call keeps its place in the group until the reader asks for the result after its own, so at most `concurrency` requests are in flight or not yet read. The first read starts the calls.
- **A reader that leaves the loop aborts the calls in flight**, and the loop ends once they have ended. At most `concurrency - 1` answers are then paid and not read, so none at a concurrency of 1. The send does not name them. Its own leave is no failure, so a `break` ends the loop with no error. When a defect came or the signal aborted before the `break`, the loop throws that error or the reason. A reader that itself throws gets its own error.

## Considered Options

- **Keep the `ReadableStream`, with `pull`, `cancel` and a high-water mark of 0.** It gives the same order, but a close that comes after the reader's cancel throws, so that race needs its own guard. The generator has no close.
- **A `TransformStream` as the channel.** Its `write` waits for the reader too, and it has the same race at the close. The AI SDK met an unhandled rejection on Node.js 26 when a reader cancels a chain of them early (`ai` 7.1.5, `src/util/async-iterable-stream.ts`, lines 29 to 32).
- **An error item in the results, as `streamText` of the AI SDK gives an `error` part.** The caller would have to look for it, and a defect that nobody looks for is hidden. `ProviderBatch` rejects.
- **`pMapIterable` of p-map.** Version 7.1.2 gives results as they complete with `preserveOrder: false`. It lost for four other reasons. After an error it drops a reply that is still on its way, which is paid. A place is free when a result is given, not when the next one is asked for, so 5 calls had started at the first result with a concurrency of 4. It takes no signal. A `break` does not wait for the calls in flight.
- **`map` of a Node.js `Readable`.** It gives results in input order too.
- **After a defect, let the calls in flight end.** Fewer half-paid calls are lost, but a defect would wait for the slowest call, and `errgroup` of Go cancels them.
- **Throw an error that names the lost answers when the reader leaves.** A `break` with no failure before it would then throw, and when the reader itself threw, JavaScript drops the error of the iterator's `return`.

## Consequences

- After an abort or a defect, up to `concurrency` more results come before the rejection. A reader that stores each one loses none.
- A reader that wants to stop and keep every paid answer aborts its signal and reads on to the rejection. It does not leave the loop.
- `send` with no read makes no call. Before, the calls started at once.
- A slow reader makes the send slower. A caller that wants all calls at full speed collects the results first, and does its slow work after.
- An answer whose own reading fails with a defect is paid and not given, and the send rejects with that defect. Two inputs do it: a host's own `Output` whose `parseCompleteOutput` throws, and a usage that genai-prices refuses. An output schema that throws does not: its result is `succeeded` with an `outputError`.
- A provider may bill a call that a stop cut. No answer of it exists, and nothing reports it.
- A model that ignores its abort signal holds the end of the loop until its call ends.

## Confirmation

The same probe after the change: the defect gave 4 of 4 answers, then the same `TypeError`; the abort gave 6 of 6 and then its reason; the reader that left had 3 paid answers and read 1, with 4 calls made in place of 34; a send that nobody read made no call. A slow reader never had more than 3 answers waiting at a concurrency of 4, where it had 47. No rejection was unhandled.

A second probe ran `@ai-sdk/anthropic` (4.0.120) on a `fetch` whose answers a stop cut in the body. With a defect, or an abort with an `Error`, a string or `null`, each cut call was a failed result before the rule above. Now the send gives the answers that came, and then the defect or the reason. A 429 that arrived after the abort was still a failed result. A `break` after a defect, an `UnknownPriceError` or an abort ended the loop with no error in the first form of this change. Now it throws the same object.

The tests are in `src/local-batch.test.ts`: "A LocalBatch that stops" and "A reader of a LocalBatch". They ran on 2026-12-26 (capricious #10330): all pass, and they fail with each of the mutants below and with each mutant that the paragraph of #10290 above names. One survived at first, the rule before the branch of a reply that does not fit the output. The test that 063c79913 added to "A LocalBatch that stops" now fails with it. In `src/local-batch.ts`:

- no wait for the reader (`untilAborted`), or a wait without the signal
- no `left.abort()`
- no `await` of the calls at the end, or no such line
- `read` opened before the `yield`
- the end of the calls put first in the list
- `Promise.all` in place of `Promise.allSettled`
- the caller's signal not joined
- the error thrown without `leaving`
- the reader's own leave thrown as an error
- the calls awaited after the `finally`, so that a `break` hides a failure

In `src/local-call.ts`: no rule for a cut call, a rule that drops every error after the abort, a rule that compares only the error and not its causes, and the rule before the branch of a reply that does not fit the output. A probe ran the inputs of the tests against each mutant in memory, and each one failed.
