# A diff can yield its state in pieces

Status: Accepted 2026-12-10 (backlog #7611).

Decision-makers: Ezz, on the option ("Decided 2026-12-10 (Ezz), replacing the step-2 parts approach" in #7611); the zukhruf session that built it, on its shape, from the evidence below.

A first load of a large stream gives one insert for each record, and the state at the end has one put for each key. A caller that commits the records with the state that follows them holds the whole load in one commit. Mail's first load in context-compiler wrote every changed entry of one state in one statement of `@zukhruf/checkpoint`'s Postgres store, and the process stopped at the 4 GB limit of the heap (#7611, 2026-12-10).

Step 2 of #7611 bounded the commit in elt: elt cut a first load into separate diffs of 10,000 changes each, `continues: true`, and a last diff that listed nothing. The review of that step found that it lost a rule of this package (`/Users/ezzabuzaid/.claude/scratch/review/elt-7611-step2-review.md`, finding 1). Each part was a diff of its own, and an index clears the keys that a diff listed when the diff finishes. Thus a key that came twice in one scan, once in each of two parts, was no longer refused. A probe loaded 15,000 keys with the first key listed again at the end: the first load passed with 2 states, and each pass after it failed with "Snapshot s returned id k0 twice in one scan". In a grouped scan, a key in two groups of two parts became a move, with no error. The same scan of 100 keys, in one part, failed on its first load.

A scan in parts (ADR 0002) is for an upstream that cannot list everything in one call. A first load can list everything in one call: it is one scan, and only its commits are too large.

## Decision

`diff` and `diffGroups` take the option `stateEvery`, a positive integer. The diff then yields a state after every `stateEvery` changes (inserts and updates), as well as the state at the end.

1. **Each state has the entries that the diff put since the state before it.** A caller commits them with the records that the diff yielded before that state. A state of `diff` puts the key of each record before it, and removes each key that `rereads` refused.
2. **A grouped diff yields a state only after a group.** The state comes after the group that brings the changes since the last state to `stateEvery` or more, so no group is in two states. A group of more than `stateEvery` changes is in one state.
3. **One scan has one set of listed keys and groups.** The keys and groups that a diff listed before a state stay listed after it. A key or group that comes twice in one scan is refused, also when a state came between the two.
4. **The vanished keys are judged once, after the scan.** Only the last state removes a vanished key, drops a group that the scan did not list, and changes the listed keys and groups of a scan in parts.
5. **Each state leaves a whole snapshot.** A state of `diffGroups` also puts each group that a record moved out of, without that record, and makes each key that no group holds any more wait in `unknown` with the group that held it, as a part of a scan in parts does. Thus a store that committed some of the states holds each key once, and a new index takes its saved entries.
6. **The index makes each state its snapshot.** `SnapshotIndex` and `GroupedSnapshotIndex` have `flush`, which gives the changes since the last state and makes them the snapshot, and keeps the listed keys and groups. `finish` gives the changes since the last state. A SQLite index commits its transaction at each state, and begins a new one; `begin` clears the keys and groups that a diff which did not finish listed before its last state.
7. **The changes of a state are read before the next state.** A SQLite index gives them from its tables until the diff yields its next state. Then they throw a `TypeError`: `The changes of a state are read before the next state of its diff`.
8. **With no `stateEvery`, a diff is as before.** It yields one state, at the end.

A run that stops after some states is followed by a complete scan against the entries that the store saved. That scan skips the keys whose entries did not change, and judges each key that it does not list, as any scan does. The package keeps no record of which states of a scan were committed.

### 2026-12-10: a flush and a finish

As built first, every state was the same change, `{ type: 'state' }`. A caller could not tell a state in the middle of a diff from the state at its end. elt needs to know: a source that keeps its own state with the snapshot, such as the date to read from, may move it only with the state that ends the diff (elt #7611, its report `/Users/ezzabuzaid/.claude/scratch/implement/elt-7611-position.md`, Open 1). elt held back each state until the next change came, so an intermediate state committed late. Only the differential knows which state ends the diff, so it says so.

A state is now one of two changes, each with `state`:

- `{ type: 'flush', state }`: a state before the end of the diff, which `index.flush()` gives. Only a diff with `stateEvery` yields one.
- `{ type: 'finish', state }`: the state that ends the diff, which `index.finish(continues)` gives. Each diff yields exactly one, as its last change.

The names are those of the two methods of the index that make the states (decision 6), so one word means one thing from the index to the caller. Both names are new, and `'state'` is no type of change: each caller that compared with `'state'` fails to compile, and decides which of the two it means. A caller that commits every state narrows on `'state' in change`.

The finish ends the diff, not the scan. A part that continues a scan in parts (ADR 0002) ends with a finish too. Its finish saves the keys and groups that the part listed, and the parts can be in different runs, so the end of a part is a point that a caller resumes from: a source that pages moves its cursor to the next page with it. A flush is not such a point: a run that stops after a flush reads the part again from its start. Thus a caller with `stateEvery` and `continues` needs the line between a flush and a finish in each part. Whether the finish also ends the scan is no news to the caller, which gave `continues`, so the change does not repeat it.

## Considered Options

- **Separate diffs with `continues: true`, cut by the caller.** This was step 2 of #7611. It loses the refusal of a key or group that comes twice in one scan, as the review found.
- **Keep the listed keys of a scan in parts across its parts.** Each part of a scan in parts can list the same key, because the upstream's pages can overlap (ADR 0002). A cut that the caller makes is not a page of the upstream, so the rule for parts is the wrong rule for it.
- **Batches inside `@zukhruf/checkpoint`'s stores.** #7611 does that too, so no statement grows with a state. A store still holds the whole state of one commit until it commits, so the commit stays as large as the load.
- **`stateEvery` on `diff` and `diffGroups`.** This option was selected. It is the checkpoint interval of a reader: Airbyte's Python CDK emits a state every `state_checkpoint_interval` records, and the Singer SDK every `STATE_MSG_FREQUENCY` records (10,000). These names come from their source, which this ADR did not read again.

## Consequences

- A caller with a large first load gives `stateEvery` and commits at each state. elt's `core/snapshot.ts` gives it to one diff, in place of the parts it cut.
- A state of `diffGroups` asks the index for its moved and vanished keys. The memory index sorts every saved key for that, and the SQLite index reads its saved keys. A diff with `stateEvery` does that once for each state, not once.
- A key that vanished from a group read before a state waits in `unknown` with its holder in that state. The last state judges it, and removes it from `unknown` when the policy does not judge it unknown.
- A source that keeps a group by its fingerprint after one of its records moved into a group of an earlier state is not refused: the state put the group without that record. With no state between them, the key comes twice, and the diff refuses it.

## Confirmation

- `src/snapshot-differential.test.ts`, each test with both strategies: a diff of 25,000 new keys with `stateEvery: 10_000` yields 3 states with the entries of the records before each, and a store that commits them holds what one state at the end gives; a key of `diff`, a key of `diffGroups` and a group listed twice with a state between them are refused; a grouped diff yields its state after the group that reaches `stateEvery`; the vanished keys come only in the last state, in `diff` and `diffGroups`; a diff that stops after a state leaves its index and a store that committed that state, so that a complete scan with either ends with the store of a scan that did not stop, also after a record moved out of a group not read yet; a `stateEvery` that is not a positive integer is refused; the changes of a SQLite state throw after the next state. Each of these 23 tests failed on the code before this change.
- 2026-12-10, `src/snapshot-differential.test.ts`, each test with both indexes and with `diff` and `diffGroups`: a diff with `stateEvery` yields a flush for each state before its end and one finish last; a diff with no `stateEvery` yields one finish, after its deletes; each part of a scan in parts ends with a finish that saves its listed keys or groups, after its flushes. Each of these 6 tests failed on the code before this change, which yielded `'state'`.
- Mutants, each caught: a state with no moved records, a state with no waiting keys, a state after `stateEvery + 1` changes, a grouped count not reset at a state, a SQLite `begin` that keeps the listed keys of a diff that stopped (plain and grouped), no guard on the changes of an earlier state, a memory `flush` that clears the listed keys, and a SQLite grouped state that keeps the changes of the state before it.
