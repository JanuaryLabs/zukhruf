# A stage gets its own fingerprint to key its partial progress

Status: Accepted 2026-12-15 (capricious #8429): step 1 of the approved plan in which capricious's run stage keeps a resume journal.

Decision-makers: Ezz chose a retry and a journal ("Both now", 2026-12-14), with the journal keyed by the stage's fingerprint; the capricious session of the plan, from the precedent below.

A stage of hours that dies near its end runs again from its start: the package keeps nothing of a failed run ([ADR 0008](./0008-the-package-never-deletes-an-output.md) leaves the stage its files, but no record). A stage can keep its own partial progress, such as a journal of the queries it answered, and read it when it runs again. It must not read progress that an earlier version of itself made: a changed definition, code or input makes that progress stale, as it makes the stage stale. The stage cannot compute that identity itself: the code identity walks the import closure and the installed packages ([ADR 0011](./0011-a-package-is-fingerprinted-by-its-installed-bytes.md)), and none of it is exported.

## Decision

- `StageContext` has `identity`, a `StageIdentity`: `{ kind: 'tracked', fingerprint }` or `{ kind: 'untracked' }`.
- A stage with untracked code gets `{ kind: 'untracked' }`, with no fingerprint. The lock does not record its untracked code, so no fingerprint could cover it, and a change of that code would keep it. A value that means "does not apply" would be a key the host could still use; the type has none.
- Any other stage gets `{ kind: 'tracked', fingerprint }`: `"sha256:"` and the hex sha256 of the canonical JSON (RFC 8785) of `{ definition, modules, packages, inputs }`, each as the lock entry that the run writes records it: the definition's fingerprint, each own module by its path, each package by name with the hash of its installed bytes, and each input file by its path.
- The run computes it from the same values that it compares with the lock just before the stage, and that it then writes into the stage's entry. So the fingerprint that a stage gets equals the hash of its entry in the lock after the run, without the outputs.
- The outputs are not in it. They are what the run makes, so they are not known before it, and a stage that runs again because an output was edited or deleted has the same work to do.
- The lock does not store the fingerprint. It holds every value the fingerprint hashes, so a reader can compute it, and the lock format stays 2.

## Considered Options

- **DVC's run-cache key, as precedent.** DVC keys its run-cache by the sha256 of the stage's lock entry with each output reduced to its path (`_get_stage_hash` and `_get_cache_hash` in `dvc/stage/cache.py`, iterative/dvc main at b59add9). The decision follows it: the key is the hash of what the lock records. It leaves out the output paths too, as they change where the stage writes, not the work it does.
- **Export the code identity, and let the stage hash it.** Each stage that keeps progress would repeat the walk and the hash, and could pick other fields than the lock compares.
- **A plain `fingerprint: string` for every stage.** A stage with untracked code would get a value that does not change when that code does, and a journal keyed by it would resume progress that other code made.
- **Store the fingerprint in the lock (format 3).** The lock already holds its parts. A new format makes every stage of every host lock stale once, for no change of output.

## Consequences

- A stage that keeps partial progress keys it by `fingerprint`, and reads it only under the same key. A run that failed, or that runs again because of an output, gets the same fingerprint; a change of the definition, a module, a package or an input gives another.
- A host keeps no partial progress for a stage with untracked code: it gets no fingerprint to key it by, so it runs from its start at every call, as it is stale at every call. DVC does the same: `_can_hash` in `dvc/stage/cache.py` refuses a run-cache key for an `always_changed` stage. A host that wants resume for such a stage makes its code tracked.
- The runtime is not in it ([ADR 0010](./0010-the-runtime-is-not-part-of-a-stages-fingerprint.md)): a stage whose work depends on it puts it in its definition, which is in the fingerprint.

## Confirmation

- Tests in `src/run.test.ts`: each stage with tracked code gets the documented hash of its lock entry's definition, modules, packages and inputs; a stage with untracked code gets `{ kind: 'untracked' }`; a stage that failed gets the same fingerprint when it runs again; a stage that runs again because its output changed gets the same fingerprint; a change of the definition, a module, an installed package, an input file and a new input file each give another fingerprint.
