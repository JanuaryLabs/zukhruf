# An error names a caller's text by quote, which keeps its first 128 characters

Status: Accepted 2026-12-25 (backlog #10914).

Decision-makers: the capricious session c106452a, from the research of 2026-12-25 on how an error names a key of any size.

An error message names the thing that failed: a key, a subject, a file name. A person searches for that word, so it belongs in the message. But the text is the caller's, and it can have any size.

Three packages of zukhruf put a key in a message, at 13 places (read 2026-12-25): single-flight, lease and mutex. 11 of them call `JSON.stringify(key)` and 2 write `"${key}"` with no escape. Both print the whole key. The first one has a worse fault: V8 ends the process for `JSON.stringify` of a flat text of 256 MiB, and no `catch` runs ([nodejs/node#66489](https://github.com/nodejs/node/issues/66489), backlog #10889). A flat text is one that V8 stores as one block, such as a text read from a socket.

How the leaders put a value in a message:

| Tool                                                                                                                                                                      | Value in the message?      | Cut and mark                                            | Quotes                                         | Where the whole value stays |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------- | ---------------------------------------------- | --------------------------- |
| [Node `ERR_INVALID_ARG_VALUE`](https://raw.githubusercontent.com/nodejs/node/v26.15.0/lib/internal/errors.js), lines 1486-1493                                            | Yes                        | 128 characters of the inspected text, then `...`        | `util.inspect`                                 | Nowhere                     |
| Node `ERR_INVALID_ARG_TYPE`, the same file, lines 1048-1053                                                                                                               | Yes                        | Over 28 characters: 25, then `...`                      | `'…'`, or `JSON.stringify` when it holds a `'` | Nowhere                     |
| [Node `util.inspect`](https://raw.githubusercontent.com/nodejs/node/v26.15.0/lib/internal/util/inspect.js), lines 2244-2267                                               | Not applicable             | 10,000, then `... N more characters` after the quote    | `'`, `"` or a backtick, by content             | Not applicable              |
| [Postgres, a failing row](https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/src/backend/executor/execMain.c), lines 1974 and 2522-2528                    | Yes                        | 64 bytes of a field, clipped at a character, then `...` | None                                           | The table                   |
| [Postgres, `Key (…)=(…)`](https://raw.githubusercontent.com/postgres/postgres/REL_18_STABLE/src/backend/access/index/genam.c), lines 239-273                              | Yes                        | None                                                    | None                                           | The table                   |
| [Go `strconv.NumError`](https://raw.githubusercontent.com/golang/go/go1.25.0/src/strconv/atoi.go), line 34                                                                | Yes                        | None                                                    | `strconv.Quote`                                | The field `Num`             |
| [Go `%.40q`](https://pkg.go.dev/fmt)                                                                                                                                      | The caller's choice        | Cuts the input, then quotes; no mark                    | `"`                                            | Not applicable              |
| [Python `reprlib`](https://raw.githubusercontent.com/python/cpython/3.14/Lib/reprlib.py)                                                                                  | Yes                        | 30 characters, with `...` in the middle                 | `repr`                                         | Not applicable              |
| [Kubernetes `field.TooLong`](https://raw.githubusercontent.com/kubernetes/kubernetes/master/staging/src/k8s.io/apimachinery/pkg/util/validation/field/errors.go), 347-361 | No: `<value omitted>`      | Not applicable                                          | Not applicable                                 | Nowhere                     |
| cacache 21.0.2, `lib/entry-index.js:25-31`                                                                                                                                | Yes                        | None                                                    | None                                           | The property `key`          |
| TanStack query-core 5.108.9, `build/modern/query.js:453`                                                                                                                  | Yes, the hash of the query | None                                                    | None                                           | Nowhere                     |
| bullmq 6.9.1, `dist/esm/classes/finished-errors.js:14-26`                                                                                                                 | Yes, the job id            | None                                                    | None                                           | Nowhere                     |
| dataloader 2.2.3, `index.js:52`                                                                                                                                           | Yes, a refused key         | None                                                    | None                                           | Nowhere                     |
| proper-lockfile 4.1.2, `lib/lockfile.js:53`                                                                                                                               | No                         | Not applicable                                          | Not applicable                                 | The property `file`         |
| redlock 5.0.0-beta.2, `dist/cjs/index.js:387`                                                                                                                             | No, only counts            | Not applicable                                          | Not applicable                                 | Nowhere                     |

The lock and cache clients leave the key out or print it raw, and none of them bounds it. Node, Postgres for a failing row, and Python bound the value in the message, and Kubernetes leaves it out. Go's `NumError` and the `Key (…)=(…)` of Postgres print it whole.

## Decision

`quote(text: string): string` gives a caller's text for the message of an error: `JSON.stringify` of at most the first 128 characters of the text, then `...` when the text was cut. The error keeps the whole text on a property, such as `key` or `subject`.

- **The limit is 128 characters**, the one of Node's `ERR_INVALID_ARG_VALUE`. It counts the characters of the text as `text.length` does, in UTF-16 code units, before the escapes. So the longest result has 773 characters: 128 control characters of 6 each, 2 quotes and 3 dots.
- **The text is cut, then quoted**, as Go's `%.40q` does. No escape is cut in half, and the closing quote is always there. `JSON.stringify` never gets a huge text, so it does not meet the V8 fault.
- **The mark is after the closing quote**, where `util.inspect` puts its own. So a text that was cut and a text that ends in dots read differently.
- **The mark gives no count.** It is in the middle of a sentence, and the length of the property gives the count.
- **A cut inside a surrogate pair is safe.** `JSON.stringify` writes the half that stays as an escape, such as `\ud83d`, so the message is well formed.
- **A text of at most 128 characters reads as `JSON.stringify` gives it**, so a message with a short key stays as it was where the place called `JSON.stringify`.

This package owns the function. How an error names a value is a fact about errors, and the package already owns the limits of `report` ([ADR 0006](./0006-a-class-says-that-a-person-can-fix-its-error-and-report-gives-a-host-the-message-or-the-stack-text.md)). It imports nothing, so each package can depend on it with no cycle.

The bound of a foreign failure text, such as the message of an error that a message repeats, is not decided here.

## Considered Options

- **`JSON.stringify(text, null)`.** The null replacer keeps V8 off the faulty path, but the message still holds 256 MiB. It is a workaround that #10889 removes.
- **`util.inspect(text, { maxStringLength: 128 })`.** Node's own API, and safe. But it changes the quotes of a short key from `"` to `'`, or to another mark by the content. It splits a long text with newlines over lines unless `breakLength` is set. The package would import `node:util`, and it imports nothing.
- **The cut of `report`, 10,000 characters with both ends kept.** That is right for a stack text. In a sentence it is too long, and its note is on a line of its own.
- **Leave the key out of the message**, as Kubernetes. A person loses the one word to search for.
- **A copy in each package.** 13 places in 3 packages hold this knowledge, and the third one is the time to extract.
- **An option for the length.** No caller needs a second value.
- **`quote`, with one fixed limit.** This option was selected.

## Consequences

- A person who needs the whole text of a long key reads the property of the error. A class that calls `quote` must have that property, or the caller must hold the text already, as the argument of its own call.
- Two long keys with the same first 128 characters give the same message. The property tells them apart.
- `quote` hides no secret: a short text is in the message whole.
- The 13 places do not call `quote` yet. That is the next step of #10914. Note of 2026-12-25: the place in `@zukhruf/lease` and the two in `@zukhruf/single-flight` call it now; the 10 in `@zukhruf/mutex` do not yet.

## Confirmation

- `src/quote.test.ts` holds requirements 36 to 39 of the [README](../../README.md#requirements).
- Probe of the built package (2026-12-25, Node 26.15.0): 128 characters give 130 and no mark, 129 give 133 with the mark, a split pair gives a well formed text, and 500 control characters give 773. A flat text of 256 MiB gives 133 characters in 0.04 ms, and the process goes on.
- The plain `JSON.stringify` of a flat text ends the process at 256 MiB, with exit 134 and `Zone Allocation failed`, and not at 255 MiB (research of 2026-12-25, Node 26.15.0). `LeaseLostError` of `@zukhruf/lease` did this for such a subject.
- For a key of 7 characters, 1,000,000 calls, in the third round: 59.9 ns a call for the plain `JSON.stringify` and 58.9 ns for `quote`, on a machine under load. The difference is inside the noise: the rounds of `quote` went from 50.0 to 68.1 ns.
