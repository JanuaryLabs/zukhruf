# A provider batch saves its reference with the sha256 of its requests

Superseded in part on 2026-12-24 (#10038) for when the file is written and what a rerun may delete. The start is saved before the provider is asked, not only before the first wait, and its batch is added once the provider answered; a rerun over a start with no batch throws `UnknownStartError`; `BatchMismatchError` no longer advises to delete the file ([ADR 0013](./0013-a-start-is-saved-before-its-provider-is-asked-and-an-unknown-start-is-never-sent-again.md)). The sha256, attaching and the delete after the last result stand.

Superseded in part on 2026-12-17 (#9062) by [ADR 0012](./0012-a-stalled-batch-fails-over-to-the-next-route-and-races-the-stalled-one.md): the file records every attempt of a send, `{ attempts: [{ route, batch, ids, sha256, stalledAt? }] }`, each with the sha256 of the requests it holds as its route filled them; a rerun attaches to every attempt, and a route the sending does not have is a `BatchMismatchError`. Attaching, the mismatch error and the delete after the last result stand.

Status: accepted by Ezz on 2026-12-09 (#7713).

A provider batch can run for hours. When the process ends during the wait, a new `startBatch` pays for every request again. The AI SDK gives a reference that can be written to a file (`BatchReference`: `version`, `id`, `provider`), but it does not say which requests the batch holds. A rerun with changed requests would read the old batch's answers as answers to the new requests.

## Decision

- `ProviderBatch` takes `reference`, the path of a file. Before its first wait it writes `{ batch, sha256 }` there: the reference, and the sha256 of the requests and of the output's JSON schema.
- A `send` that finds the file attaches to its batch when the sha256 is the same, and throws `BatchMismatchError` when it is not. It sends nothing in either case.
- The file is deleted after the last result was read. A caller that stops reading early keeps the file, so the next `send` reads the same batch again.

The probe of 2026-12-09 started one batch, stopped after the first result, and the rerun attached to the same batch (one start). A file with another sha256 gave `BatchMismatchError` and no start.

## Rejected

- **A store of batches, as `@agentproto/batch`'s `BatchStore`**: the caller has one file of its own for each job. A store with a folder for each batch would keep requests and results that the caller already has.
