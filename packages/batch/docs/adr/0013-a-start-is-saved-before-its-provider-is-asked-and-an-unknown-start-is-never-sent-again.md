# A start is saved before its provider is asked, and an unknown start is never sent again

Superseded in part on 2026-12-25 (#10265) for an abort. The reason of the aborted signal proves nothing about the start, also when it is an error of the list below, such as the 401 of another call: a start that was asked is then unknown and keeps its entry, and one that was only saved leaves the file ([ADR 0015](./0015-an-error-leaves-the-package-through-one-exit-and-an-ai-sdk-error-that-is-no-failed-model-call-leaves-as-a-batchsdkerror.md)).

Superseded in part on 2026-12-24 (#10151) for the error that leaves the package. The send rejects with the `ModelCallError` of the provider's error, and the `refused` event and the `AggregateError` of a failed removal hold it too. Any other error of the AI SDK leaves as a `BatchSdkError` (#10265, [ADR 0015](./0015-an-error-leaves-the-package-through-one-exit-and-an-ai-sdk-error-that-is-no-failed-model-call-leaves-as-a-batchsdkerror.md)); the raw error leaves only when it is neither. Which errors prove that nothing started stands, and is still read from the raw error ([ADR 0014](./0014-a-refusal-leaves-the-package-as-a-modelcallerror-and-the-route-choice-reads-the-raw-error.md)).

Status: Accepted 2026-12-24 (backlog #10038).

Decision-makers: Ezz, on saving first and on 503 and 529; the agent-backlog session 4a16bebe, on the rest of the list and on where the entry is saved.

`ProviderBatch` saved its reference file only after `startBatch` returned ([ADR 0004](./0004-a-provider-batch-saves-its-reference-with-the-sha256-of-its-requests.md), [ADR 0012](./0012-a-stalled-batch-fails-over-to-the-next-route-and-races-the-stalled-one.md)). Whatever stopped the process between the provider's accept and that save lost a job that may be paid, and a rerun started a second one. Nine such causes were found: a socket dropped after the body, an abort while the answer is on its way, a 2xx that cannot be read, an answer that `OpenRouterBatch` cannot parse, a warnings logger that throws, a sha256 over one string of the whole send (longer than V8's 536,870,888 characters), a clock with an invalid time, a file that cannot be written, and a kill.

`Failover` had the same fault. It read each `APICallError` as "no batch exists", but the AI SDK also gives one for a dropped socket and for an unreadable 200. It then started the next route at once, so two jobs ran and one was saved.

## Decision

A start is in the file before its provider is asked, and only a proof takes it out.

- **The life of an entry.** Inside a wrapped `doStartBatch`, the last step before the provider's own, `ProviderBatch` saves `{ route, provider, model, ids, sha256, startedAt }`. The provider and the model are the route's at that moment: `route` is only a place in the sending, and the sending that finds the entry can have another route there. Once the provider answered, the first step adds `batch` to that entry. Both saves use `durableWrite` of `@zukhruf/fs`: the new file replaces the old one in one step and is on the disk before the next step. Thus an abort before the call leaves no entry, and a warnings logger that throws, which the AI SDK calls after `doStartBatch`, loses no batch.
- **The sha256 is taken one request at a time.** It is the digest of the same bytes as before, `JSON.stringify({ requests, format })`, so the file of a batch that an older release started still attaches. `OpenRouterBatch` builds its request body in pieces too, and `AnthropicTokenCounter` keeps the batch body of one request at a time, so the package builds no string of a whole send.
- **Proof that nothing started.** The entry leaves the file, and `Failover` starts the next route:

  | Error                                                                                                                                                  | Why it is proof                                                                              |
  | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
  | A 4xx status, except 408 and 409                                                                                                                       | The provider refused the request.                                                            |
  | 503 and 529                                                                                                                                            | A ruling, not a proof: see below.                                                            |
  | `InvalidArgumentError`, `InvalidPromptError`, `LoadAPIKeyError`, `LoadSettingError`, `NoSuchModelError`, `UnsupportedFunctionalityError` of the AI SDK | They are about the request or the settings, before anything is sent.                         |
  | `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `UND_ERR_CONNECT_TIMEOUT` as the `code` of the error's `cause`                                               | No connection was made. Without them, each send from an offline machine would need a person. |

- **503 and 529 count as nothing started, by Ezz's ruling of 2026-12-24:** "cascade but we need to be smart and log the error so we can diagnose". No provider's page says that an overloaded answer created no batch: OpenAI documents 503 as `server_is_overloaded`, OpenRouter gives one when its own check fails, Anthropic documents 529 as `overloaded_error`, and a proxy can answer 503 for a request that it passed on. The risk is a second paid job. Move the two to the unknown side if a duplicate job is ever seen.
- **Everything else is unknown.** 408, 409, every other 5xx, a 2xx that cannot be read, an abort during the call, `UND_ERR_SOCKET`, and any error that the list does not name. The entry stays, the send rejects with that error, and no other route starts.
- **An unknown start needs a person.** A later `send` or `estimate` throws `UnknownStartError { path, provider, model, startedAt, requests }` before any call to a provider, and before the sha256 check, so that changed requests do not hide it. Its provider and model come from the entry, never from the sending. Its message is enough to act on: first make sure that no process is still sending with the file, because the provider lists a batch only once it accepted it; then look in that provider's list; then add the batch to the entry, or delete that one entry. After a stall the file also holds the older batch, which still runs, so no other entry goes. An empty list of attempts reads as no file, so deleting the only entry is enough. An entry on a route past the sending's last one throws `BatchMismatchError`, which no longer advises to delete the file.
- **The progress event `refused` is the diagnosis.** It carries `outcome` (`nothing-started` or `unknown`), `statusCode`, `message` and the `error`. There is no logger: the host prints the event.
- **A failed second save names the batch.** The provider accepted the job, so the error gives the `batch` object to add to the entry.
- **A failed removal keeps the provider's answer.** When a start is refused and its entry cannot leave the file, `refused` is given, and the send rejects with an `AggregateError` of the provider's error and the save's. The entry stays on the disk, so later sends throw `UnknownStartError`; the message says that nothing started and to delete the entry. No other route starts: its own start could not be saved either.

## Considered Options

- **Save the entry before `startBatch`.** `startBatch` checks the signal and builds every prompt before it calls the provider, so an abort there would leave an entry for a job that never existed. The id of the batch would also be lost when the warnings logger throws.
- **Read every AI SDK error that is no `APICallError` as proof.** `InvalidResponseDataError`, `EmptyResponseBodyError`, `JSONParseError` and `TypeValidationError` are about an answer that did arrive.
- **Find the job in the provider's list.** OpenRouter's create takes no metadata and no idempotency key, so a match by time and size is a guess. A person makes it.
- **Refuse a send that is longer than one string.** It would turn a limit of the hash into a rule for callers, and the hash does not need the string.

## Consequences

- An error that throws before the send but is not in the list, such as a `RangeError` of a batch API that builds its body as one string, leaves an unknown start that a person must clear, though nothing ran.
- While a stall's successor starts, the stalled attempt has no `stalledAt` in the file yet: with it, the file would be a mismatch once a person deletes the entry of the start. A person who adds the batch instead gets two running attempts. The send gives the same results, but it waits for the first batch before it moves the ids that the second left unanswered.
- An older release cannot read an entry with `startedAt`. It rejects the send and starts nothing.
- Still open: the file is deleted after the last result was given, which can be before the caller stored the results (#10185). A process that ends between the two pays again on the next send.
- Still open: no lock is held on the file. Two sends that both read it before either saves start two batches, and the last save wins.

## Confirmation

`src/start-record.test.ts` drives `send` and `estimate` with a fake batch API, and with `@ai-sdk/anthropic` against a local server: the fake reads the file during its start and finds the entry with no batch; the sha256 of a fixed send is the one that 0.8.753 saved; a send of 520 requests of 1 MiB completes (0.8.753 threw `Invalid string length` after the start); a dropped socket, an unreadable 200, 408, 409, 500, 502, 504 and an abort during the call keep the entry, start no second route, and make the next send throw `UnknownStartError`; a 400, a 503, a 529, a refused connection and a request that `OpenRouterBatch` refuses pass to the next route. One parameterized test drives each status, class and code of the rule, and their neighbours on the unknown side. An `OpenRouterBatch` create of 545 MB arrives whole at a local server. `src/estimate.test.ts` counts a send of 519 requests of 1 MiB and a PDF through `AnthropicTokenCounter`, which threw `Invalid string length` while it kept the whole batch body.

Sources, read 2026-12-24: [Anthropic's errors](https://platform.claude.com/docs/en/api/errors), [OpenAI's error codes](https://developers.openai.com/api/docs/guides/error-codes) (on `APIConnectionError`: "The server may already have accepted the request."), [OpenRouter's batch quickstart](https://openrouter.ai/docs/batch-quickstart), and `post-to-api.ts` and `handle-fetch-error.ts` of `@ai-sdk/provider-utils` 5.0.92. The study is `~/.claude/scratch/research/provider-batch-oversized-sends.md`.
