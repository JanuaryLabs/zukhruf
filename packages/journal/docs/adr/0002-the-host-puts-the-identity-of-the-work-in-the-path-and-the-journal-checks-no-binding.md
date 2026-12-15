# The host puts the identity of the work in the path, and the journal checks no binding

Status: Accepted 2026-12-15 (backlog #8429).

Decision-makers: the capricious session of #8429, from `@zukhruf/checkpoint` ADR 0003 and the leaders below.

A journal of a piece of work that changed holds stale entries. A rerun that reads them skips items whose results came from the old code or config. Two designs keep a rerun from reading them:

- **A binding check.** The file stores a hash of the work, and a read compares it. `@zukhruf/batch` does this for a reference to a running provider batch, and throws `BatchMismatchError` on a mismatch (batch ADR 0004). There, a mismatched file points at a paid batch that still runs, so throwing it away loses money.
- **Identity in the key.** `@zukhruf/checkpoint` [ADR 0003](../../../checkpoint/docs/adr/0003-a-checkpoint-belongs-to-a-consumer-group-a-stream-and-a-partition-and-an-input-with-a-new-identity-has-a-new-checkpoint.md) puts each fact of the identity of the input into the key, and keeps no binding check: "No leader keeps a separate check that compares the saved input with the current one", and elt's binding check gave faults when the code changed (#2075, #2116, #2627).

The leaders of evaluation key their records by the id of the run and the item: inspect_ai pairs a task with its log by `task_identifier`, a hash of the file, the arguments, the model, the solver and the config (`_eval/evalset.py:2441-2463`, 0.3.297), and Phoenix resumes by experiment id (`resume_experiment(experiment_id, …)`, client 5.0.0).

## Decision

1. The host names the file of the journal, and puts each fact of the identity of the work into that name: the input, the code, the config, and the shape of the entries. capricious, for example, writes `<outDir>/.journal/<collection>/<split>/<system>.<fingerprint>.jsonl`, where the fingerprint is the identity of the run stage (#8429).
2. The journal stores no hash and compares nothing with the work. A changed piece of work has a new path, so its journal starts empty.
3. A line of the right path that `parse` refuses is damage, not a change of the work. `read()` throws `CorruptJournalError` for it ([ADR 0001](./0001-a-journal-is-an-append-only-json-lines-file-that-drops-a-torn-last-line-and-refuses-any-other-bad-line.md)).
4. The journals of old keys stay until the host deletes them. A host that keeps one journal for each piece of work deletes the other keys when it starts.

## Considered Options

- **A header line with a hash, and a mismatch error, as `@zukhruf/batch`.** A stale journal holds results of an older piece of work, which are worthless: the host would only delete it and start again. The error would add a step and no choice.
- **A header line with a hash, and a silent restart on a mismatch.** One file for each name would then flip between two pieces of work that run in turn, and lose the entries of each.
- **Identity in the path.** This option was selected.

## Consequences

- The host computes its identity. A host without a fingerprint of its code can miss a change of the code, and reuse stale entries. capricious takes its fingerprint from `@zukhruf/incremental` (#8429, step 1).
- The package has no option, header or error for a mismatch.

## Confirmation

- `src/journal.test.ts`: "a missing file has no entries", so a new path starts empty.
- `@zukhruf/checkpoint` ADR 0003, and its surveys A, B and C of 2026-11-27.
