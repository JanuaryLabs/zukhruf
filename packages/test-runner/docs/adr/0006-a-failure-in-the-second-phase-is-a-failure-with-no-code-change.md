# A failure in the second phase is a failure with no code change

Status: Proposed 2026-12-03 (backlog #7062).

Decision-makers: the zukhruf session c0ef1e38, from the leader below.

A test file runs in the second phase only when it passed in its last run and nothing it read changed (ADR 0003). When it fails there, the code that the record sees is not the cause. Two causes remain:

- **An input outside the record** (ADR 0004): a Docker image, the state of a server, a program that is not Node, a file that the global setup reads.
- **A flaky test:** a test whose result changes with no change to its inputs.

`@useblacksmith/vitest` reports the same class in its `shadow` mode, which "runs every test but logs what the affected selection would have run and which failing test files it would have skipped". Its README suggests that mode to try the plugin before you rely on its selection. Here every run with a record gives this number, at no extra cost.

## Decision

After a run, the runner names each test file that failed in the second phase as a **failure with no code change**. It says that the file passed in its last run, that nothing it read changed, and that the cause is an input outside the record or a flaky test. The exit code does not change.

## Considered Options

- **Report it as any other failure.** The reader cannot tell a failure that the change caused from one that it did not.
- **Retry the file,** as `Microsoft.Testing.Extensions.Retry` or pytest-rerunfailures do. A retry hides a flaky test, and zukhruf fixes the cause of a flaky test instead.

## Consequences

- Each such failure names a gap of the record or a flaky test. Each one is worth a backlog item: a gap of the record goes to this package, and a flaky test to its owner.
- The count of these failures over many runs is the evidence that a later decision to skip unaffected files needs (ADR 0002).

## Confirmation

- The leader: the README of `@useblacksmith/vitest` 0.7.2, option `shadow`.
- The tests of the implementation will show a file that passes, then fails with no change to what it reads, and the runner naming it.
