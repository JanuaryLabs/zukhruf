# An error leaves the package through one exit, and an AI SDK error that is no failed model call leaves as a BatchSdkError

Changed on 2026-12-25 (#10638), by a subagent of the capricious session 769dd6c7: the message of a failed result of `LocalBatch` is the message that a rejection with the same error has. `LocalCall` takes it from `leaving`. So a failed model call no longer keeps the error's own message in a result. It has that of the `ModelCallError`: the known key shapes are masked, a page or a long body of an upstream is left out, and at most 400 characters stay. That limit, which the Consequences below give only for a `ModelCallError`, now holds for a failed result too. The `type` and the `statusCode` of a result are still those of the error, and `LocalCall` now takes the last error of every `RetryError` in the chain, as `leaving` does. Before, a tool result of another shape for `@ai-sdk/anthropic` put its text in a failed result before any request was sent, and a 401 that repeats the key put the key in it. The list below has one more class, `UnsupportedModelVersionError`, so a rejection gives its message too.

Status: Accepted 2026-12-25 (backlog #10265).

Decision-makers: Ezz, asked for one owned error with no mark at the exits of the package, with a message only for the classes on a list: "Yes". The design and its measurement come from the research for #10265. The agent that built it chose which aborts give the signal's reason.

After [ADR 0014](./0014-a-refusal-leaves-the-package-as-a-modelcallerror-and-the-route-choice-reads-the-raw-error.md) a failed model call left with no request in it, and every other error of the AI SDK left as it was. Those errors hold the caller's prompts, a request body or the provider's answer: `InvalidArgumentError` for a duplicate id has every request in `value`, `InvalidPromptError` has the prompt, and the `APICallError` of an answer that cannot be read has the request and the response. A map of 71 errors that can leave `send` or `estimate` showed private text on 41. `report` of `@zukhruf/errors` printed it for 23, because `TypeValidationError` and `JSONParseError` write the whole value into their message, and `report` prints the messages of the causes. So to drop the fields is not enough.

The SDKs of OpenAI, Anthropic and Stripe for JavaScript keep the request body off their errors, and give an id or the status. The AI SDK does the same for its own UI errors, and has no option for its provider errors.

## Decision

Each error of a send and of a token count passes one function, `leaving(error, signal)` in `src/leaving.ts`. Inside, errors stay raw.

| The error                                                                      | What leaves                                 |
| ------------------------------------------------------------------------------ | ------------------------------------------- |
| Of an aborted signal, or with the signal's reason among its causes             | The signal's reason, the same object        |
| A failed model call (`modelCallError` knows it)                                | A `ModelCallError`                          |
| Any other that is an `AISDKError`, or has one among its causes                 | A `BatchSdkError`                           |
| Node's error for a text that is no URL (`ERR_INVALID_URL`)                     | A `BatchSdkError`                           |
| Any other: an error of this package, a bug, an error of the file or the caller | The same object                             |
| A `RetryError`                                                                 | What its last error gives by the rows above |

- **`BatchSdkError` holds two strings**: `type`, the name of the error, and a message. Its constructor takes no `cause` and copies no field.
- **The message is the error's own only for a class on a list.** Any other error gives its name and says that the message is left out. The text does not name the AI SDK, because a host's own error with an SDK error under it leaves this way too. So a class that a later SDK adds is closed until someone reads its messages.

  | Class                            | Why its message is safe                                                                                                                                                                                         |
  | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `APICallError`                   | Only with a 2xx status: an answer that cannot be read. The message is the AI SDK's "Invalid JSON response"; the body is in a field. With a 3xx it is the provider's own words with no limit, so it is left out. |
  | `InvalidArgumentError`           | It names the parameter, the rule, and at most a request's id. The value is in a field.                                                                                                                          |
  | `InvalidMessageRoleError`        | It names the role.                                                                                                                                                                                              |
  | `InvalidPromptError`             | It is a fixed sentence. The prompt is in a field.                                                                                                                                                               |
  | `NoSuchProviderReferenceError`   | It names the provider and the names of the keys. The reference is in a field.                                                                                                                                   |
  | `UnsupportedFunctionalityError`  | It names the feature or the media type.                                                                                                                                                                         |
  | `UnsupportedModelVersionError`   | It names the version, the provider and the model. It is known by `instanceof`: it has no `isInstance` of its own, and the one it inherits is true for every `AISDKError`.                                       |
  | `TypeError` of `ERR_INVALID_URL` | It is Node's fixed "Invalid URL". The text is in a field.                                                                                                                                                       |

- **No mark.** A bad request is a bug of the program, and nobody corrects an answer that cannot be read with a setting. So `report` gives the stack. That of a `ProviderBatch` has the frames of the caller; that of `LocalBatch.send` does not, because its calls run apart from the reader of the results.
- **The exits**: the one `catch` of `ProviderBatch.send`; the `error` and `message` of the `refused` event, the `Refusal` that a `Sending` gets and the member of the `AggregateError` of an entry that could not be removed; the token count of both estimates; and `LocalBatch.send`.
- **An abort gives the signal's reason, and only an abort does.** The AI SDK wraps a reason that is no `AbortError` when the signal aborts in the body of an answer. A signal that aborted while something else failed does not hide that failure: "Batch X started, but the file could not be saved with it" is the only record of a paid batch. A refused last route is the exception, because the caller has stopped and nothing was paid: the reason leaves in place of the refusal.
- **The reason is no refusal.** It can be the 401 or the refused connection of another call that ran beside the send, and it proves nothing about the start. So `isReason` is asked before `nothingStarted`: an asked start stays unknown and keeps its entry, and one that was only saved leaves the file. The AI SDK copies or wraps a reason with a network code, so `isReason` compares the causes too. A 401 of this start, whose body the abort cut, is still a refusal when the AI SDK gives its status. For an `AbortError` or an `APICallError` as the reason it throws the reason alone, so the start is unknown.
- **The route choice does not change** but for an abort. `nothingStarted` and `statusCode` read the raw error before the exit.
- **A refused token count has Anthropic's words** and names `count_tokens`. An answer that is not Anthropic's JSON gives only the status text.

## Considered Options

- **A check of the ids before `startBatch`.** It closes one leak of ten, and `ai` has that check.
- **`modelCallError` knows these errors.** Its class has the mark of an error that a person can fix, and a bad prompt is not one.
- **Delete the fields of the SDK's error.** They are read-only, the list is open, and the message holds the value too.
- **Hide the fields.** The cause and the message still print.
- **Mask private text in any error.** It guesses at text. The writer of a class keeps its message safe (`@zukhruf/errors` ADR 0006).
- **The signal's reason for every error after an abort.** It loses the id of a batch that the file could not be saved with.

## Consequences

- A host that tested `InvalidArgumentError` or `InvalidPromptError` around `send` or `estimate` tests `BatchSdkError` and its `type`, or only prints `report(error)`.
- A person who looks for a wrong provider option reads that the options are invalid, and not which field. To see the value they make the same call with the AI SDK.
- The words of a provider can still repeat a part of a prompt: in a `ModelCallError` (at most 400 characters), in a failed result and in the `ended` event. The package does not read them.
- `OpenRouterBatch` and `AnthropicTokenCounter`, used without this package's batches, throw the AI SDK's errors as they are.
- A key with a line break inside it is still on an error: Node's `TypeError` for a header value that is not valid has the whole key in its message, and it leaves as it is.
- An error with an SDK error only among the members of an `AggregateError` of the host's own batch API passes as it is.
- One form of a reason is still read as a refusal: an `APICallError` with a 4xx status, a network `code` on itself and no `cause`. `handleFetchError` of the AI SDK throws a copy that shares no object with it, so `isReason` is false, the entry leaves the file, and the next send can start a second batch. No class or call that builds such an error was found.

## Confirmation

The map with this change: 2 of 71 errors hold private text, and `report` prints it for the same 2. Both are a 400 of the provider that repeats the request. 252 cases of a start, a status check, a read of the results and a count, each before and after the change, have the same outcome, calls, next route and saved entry. On 2026-12-25 a local server took a start and did not answer, and the signal aborted with one of eight reasons. For both providers, each of the eight keeps the entry, and the next send throws `UnknownStartError` after one start. Before `isReason`, six of the eight lost the entry; a test of `error === signal.reason` alone still lost it for four, the reasons with a network code. `src/start-record.test.ts` has the map as parameterized tests: each class through each call, the requests that the AI SDK refuses, and the answers that it cannot read. It also has tests for a class that is not on the list, the abort, the stack and the words of a refused count.
