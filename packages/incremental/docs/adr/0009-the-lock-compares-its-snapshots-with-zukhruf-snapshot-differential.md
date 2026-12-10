# The lock compares its snapshots with @zukhruf/snapshot-differential

Status: Accepted 2026-12-10 (backlog #7756).

Decision-makers: Ezz asked for the use of `@zukhruf/snapshot-differential` (2026-12-10). The zukhruf session of #7756 decided the mapping from that package's README.

Each lock entry holds four keyed sets: the input files, the output files, the modules and the packages, each a key with a fingerprint. A status compares each set with the current scan and classifies what is new, modified or deleted. `@zukhruf/snapshot-differential` owns that knowledge: compare two keyed snapshots and classify the changes. Writing it again here would be a copy.

## Decision

- Each of the four sets is a snapshot of a `SnapshotDifferential` with `ClosedWorld` as its deletion policy (a key that is not in the scan is deleted), and with `fingerprint` given: the sha256 that the package already took, or the version of a package, not hashed again.
- The diff's `insert`, `update` and `delete` are the reasons' `new`, `modified` and `deleted`. An update's `savedFingerprint` gives the old version of a package.
- The snapshot index is a `MemorySnapshotIndex` filled with the stage's lock entry. A diff that is stopped before its `finish` changes nothing (snapshot-differential ADR 0012), so `plan` reads and writes nothing, and a stage that fails keeps its old entry.
- `run` writes the `finish` state of each diff into the stage's lock entry. The lock keeps each key as a plain path, such as `runs/bm25.txt`, as `dvc.lock` does, so a person reads it in a git diff (the host commits the lock for provenance). At the boundary the key becomes the differential's key, which its glossary defines: "the JSON array of the primary key values of a record" (`["runs/bm25.txt"]`), and back. The value of each entry is saved as the differential gives it.
- Both packages are in the base layer.

## Considered Options

- **A hand-written comparison of two maps.** It copies the knowledge of `@zukhruf/snapshot-differential`.
- **The differential's keys as the lock's keys** (`"[\"runs/bm25.txt\"]"`). No conversion, but every key of a committed lock reads as a quoted JSON array in a git diff. The conversion uses the key form that the differential documents as a glossary term, not an internal detail, so it copies no knowledge.

## Consequences

- An input folder larger than memory can later use `SqliteSnapshotIndex` from `@zukhruf/snapshot-differential/sqlite`.
- If the differential ever changes its documented key form, this conversion changes with it.

## Confirmation

- `@zukhruf/snapshot-differential` README: `ClosedWorld`, the caller's `fingerprint` (its ADR 0008), the `insert`, `update` and `delete` changes, the `finish` state, and `MemorySnapshotIndex(saved)`; its CONTEXT.md term "Key".
- A test writes a lock, reads it back into a `MemorySnapshotIndex`, and a second diff of an unchanged scan reports no change.
