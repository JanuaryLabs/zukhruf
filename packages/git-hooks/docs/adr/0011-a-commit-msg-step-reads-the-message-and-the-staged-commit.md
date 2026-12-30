# A commit-msg step reads the message and the staged commit

Tests changed on 2026-12-30 (#11984): the test of `src/commit-msg.test.ts` that `generate` is a type error in a commit-msg step is deleted, so only the compiler shows it now, in the hook file of a repo. The two tests that the Confirmation names stay.

Status: Accepted 2026-12-15 (backlog #8368, #5842, #6065).

Decision-makers: the owner, 2026-12-15 (session 77cedb94, recorded on #8368): "a commit-msg step gets { message, commit } (the staged Commit; git runs commit-msg with the commit index) in place of the message alone". The shape of the run: the implementer session of step 1 of that plan, from `runPreCommit` of this package.

Three checks judge the message against the files that the commit stages. #5842 stops a commit whose type releases nothing, such as `test`, when it stages files that a published package ships, because npm then never gets the change. #6065 stops a `fix` commit that changes shipped source and stages no test. #8368 stops a commit that changes the public API of a published package when its message names no item in the repos that use it. A pre-commit step reads the staged files but not the message: git runs pre-commit before the message is written. A commit-msg step got only the message (`Step<CommitMessage>`), so no step could read both.

Git runs the commit-msg hook with the index of the commit in GIT_INDEX_FILE, as it runs pre-commit: `run_commit_hook` in git's `commit.c` sets the variable for each hook of `git commit`. For `git commit --only <paths>` that is a temporary index that holds HEAD and the named paths. So the staged commit that a pre-commit step reads is readable in commit-msg too, through the same hook environment. The first test under Confirmation shows it.

## Decision

The subject of a commit-msg step is `CommitMsg`: `{ readonly message: CommitMessage; readonly commit: StagedCommit }`. `commitMsg(steps)` takes `Step<CommitMsg>[]`. The run opens the `StagedCommit` as `runPreCommit` opens its `Commit`: with the hook environment for git, the tool environment for tools, and its own `Snapshots` (hook `'commit-msg'`, with the nx cache of pre-commit), which it deletes after the last step, also when a step fails or throws.

`NxReleaseScope`, `NoBreakingChange` and `NoAttributionTrailer` read `{ message }`. Their outcomes and texts do not change.

## Considered Options

- **Keep `Step<CommitMessage>` and give a step the commit another way, such as a second argument or a property on `CommitMessage`.** A second argument breaks the one-subject shape of `Step<Subject>` that each hook shares (ADR 0001). A `commit` on `CommitMessage` mixes the text that git gives in a file with the index of the repo, so a message read outside a hook would carry a commit that does not exist.
- **Write the message to a file in pre-commit, or read it from `.git/COMMIT_EDITMSG` there.** Git writes the message after pre-commit runs, and `-m`, `-F` and the editor reach it at different times; pre-commit cannot read the message that git commits.
- **Keep both subjects, with an adapter for `Step<CommitMessage>`.** The package keeps no backward compatibility: one subject, and each step moves to it.
- **A `CommitMsg` of the message and the staged commit.** This option was selected. It reuses the read side of `Commit` (`StagedCommit`), so a commit-msg step reads the tree, the changes and a snapshot with the same API as a pre-commit step.

## Consequences

- A repo's own commit-msg step moves from `Step<CommitMessage>` to `Step<CommitMsg>` and reads `{ message }`. A step that keeps `Step<CommitMessage>` is a type error in `commitMsg([...])`.
- A commit-msg step that opens a snapshot pays for the clone, as a pre-commit step does. Steps that read only the message open none, so their cost does not change.
- A commit-msg step gets a `StagedCommit`: the read side of `Commit` (`installRoot`, `tree`, `changes`, `touches`, `snapshot`), without `generate`. Git commits the index after the commit-msg hook, and nothing there stages a generated file again or guards the index, as the pre-commit run does, so a commit-msg step has no generate. `Commit extends StagedCommit` with `generate`, and only a pre-commit step gets it; a commit-msg step that calls `generate` is a type error.

## Confirmation

- `src/commit-msg.test.ts`: `git commit --only -- a.txt`, with b.txt staged by another session, gives the step the changes `[['modified', 'a.txt']]` and the subject of the message; a snapshot that a step opens is gone after the hook when a later step throws, and no commit is made. Both tests caught their mutation of `src/run/commit-msg.ts` (the write-test `mutate.mjs`): the `StagedCommit` built with the tool environment, which has no GIT_INDEX_FILE, and the snapshots held with `const` in place of `await using`.
- The tests of `NxReleaseScope`, `NoBreakingChange` and `NoAttributionTrailer` run through the real hook and pass unchanged.
