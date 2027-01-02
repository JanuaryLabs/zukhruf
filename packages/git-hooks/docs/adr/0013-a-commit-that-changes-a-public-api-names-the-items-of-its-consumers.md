# A commit that changes the public API of a published package names the items of its consumers

Amended on 2027-01-02 (#10499): an entry of the trailer is the id of an item, `#<id>`, and the form `<repo>#<id>` of the Decision is refused. The trailer asked authors for the names of the consumers, so in 30 days 65 commits of this public repo named a private one. An id is unique across the repos of agent-backlog, so the name said nothing that the step needs. The check that the item is in the repo of the entry (point 3) went with the name; the check that it exists in another repo (point 4) stays. The trailer itself stays: since 2026-12-15 it led to 301 items, and 160 of them are done.

Amended on 2026-12-25 (#10255): decision 7 catches the `ProgramNotFoundError` of `@zukhruf/process`, not each `ENOENT` of the start. Node gives `ENOENT` for a missing folder of the command too, so a snapshot whose folder was gone passed as a machine with no agent-backlog. It is now an error, the `WorkingDirectoryError` ([process ADR 0017](../../../process/docs/adr/0017-starterror-is-a-family-and-the-leaf-says-whether-a-person-installs-the-program.md)).

Amended on 2026-12-16: agent-backlog's CLI took a noun–verb grammar with no aliases. The step now asks `agent-backlog items list --item <ids> --json`, which still leaves out an id it does not have, and reads the items from the `items` array of its list document, `{ "items": [ … ], "pagination": { "next": … } }`, in place of a bare array. `show <id>` is now `items inspect <id>`, which exits 1 for an unknown id. Point 3 and the last Consequence below keep the old command names as written; the decision is unchanged. While the installed agent-backlog and the installed @zukhruf/git-hooks disagree on the grammar, the step fails with the CLI's error, since it catches only the `ENOENT` of the start (point 7).

Amended on 2026-12-24 (#9606, #10015): a merge answers only for a report whose staged content differs from every parent, HEAD and each commit of MERGE_HEAD, because each merged commit carries its own trailer. Before, the step compared a merge with HEAD alone, so it refused the merge of a `git pull` for the API changes of the commits that the merge brought in. git finds the paths: `git diff --name-only` of the staged tree and all the parents is a combined diff, which lists only the files that differ from each parent. A report that git merges cleanly from changes of both sides differs from both, so it still needs the trailer.

Status: Accepted 2026-12-15 (backlog #8368).

Decision-makers: the owner, 2026-12-15 (session 77cedb94, recorded on #8368), for the trailer, `Consumers: none`, the check of each id in another repo, the refusal text and that completeness is not checked. The implementer session of step 6 of that plan, for how the step reads the items and the texts of a wrong trailer.

A breaking change of a package is allowed; a consumer that nobody tells about it is not. On 2026-12-15 the owner said: "don't be afraid of breaking changes. when you do them make sure to file item in corresponding repos". Before this record no check held that rule: `NoBreakingChange` reads only the Conventional Commits marker, so a commit that changed the API of a package passed with no word to the repos that use it. Since step 5 of the plan, each published package of zukhruf commits its API Extractor report, `etc/<name>[.<subpath>].api.md`, one for each entry point (`@zukhruf/nx` ADR 0034), and the pre-push build fails when a report is stale. A change of the public API therefore shows as a staged change of a report.

## Decision

`ConsumerItems` (`consumers`), a commit-msg step, stops a commit that adds, changes or deletes the API report of a project in the repo's nx release group, unless its message has a `Consumers` trailer that names, for each repo that uses the package, the agent-backlog item filed there: `Consumers: meddit#8123, elt#8124`.

1. **The API changes when a report changes.** A report is no input of the build, so the step does not use the build inputs of [ADR 0012](./0012-a-staged-path-ships-when-nx-counts-it-as-a-build-input-of-a-release-project.md). The worker of ADR 0012 gives the changed paths `<root>/etc/*.api.md` of each release project, matched by the root of the project that owns them, with the package name (`changedApiReports`). API Extractor writes its report to `<projectFolder>/etc/` by default. A commit with no path that matches `**/etc/*.api.md` passes without nx.
2. **A trailer, not a body sentence.** git reads trailers (`git interpret-trailers --parse`), so the step reads them as `CommitMessage.trailers` does, and a tool such as `git log --format=%(trailers:key=Consumers)` lists them later. The key is read without case, as git reads keys; several `Consumers` trailers add up.
3. **Each id is checked in agent-backlog.** An id that does not exist, or that names an item of another repo than the entry says, points the reader of the commit at nothing. The step asks `agent-backlog list --ids <ids> --json` once, which lists the items of the ids that exist, in any repo, and leaves out the others; `show` exits 1 for an unknown id, and its message would have to be parsed. It compares the `repositoryName` of each item with the repo of the entry.
4. **Each item is in another repo.** The migration happens in the consumer, so an item of the repo of the commit is not one. The step compares the `gitCommonDirectory` of the item, which agent-backlog records as a real path, with `commit.gitCommonDirectory()`, the real path of `git rev-parse --path-format=absolute --git-common-dir`, the same in each worktree of the repo.
5. **`Consumers: none` passes.** A package that no repo uses yet, or a change that no consumer reads (a new export), needs no item. The author says so in the same place where the items would be, so a reader of the history sees the decision.
6. **Completeness is not checked.** zukhruf does not know its consumers: `NewestRelease` runs in a consumer and pulls from the producer, never the other way. A list of consumer repos in the producer would be a copy of facts that each consumer owns, and it would go stale. The author names the repos; the step checks only that each named item is real.
7. **Without agent-backlog the step checks the form only (Ezz, 2026-12-15: a commit must work on a machine with no agent-backlog).** The step runs the CLI and catches only the `ENOENT` of its start (EAFP). Then an entry that is not `<repo>#<id>` still stops the commit, the trailer is still required, and a well-formed trailer passes with `the Consumers trailer names <entries>; no agent-backlog is on the PATH, so its items are not checked`. Any other failure of the CLI is an error with its output. The CLI runs in a snapshot of the staged commit with the tool environment ([ADR 0004](./0004-a-step-reads-a-tree-and-runs-its-tools-in-a-snapshot.md)), so `AGENT_BACKLOG_URL` reaches it.

## Considered Options

- **A list of consumer repos in the producer, and a check that each has an item.** It needs zukhruf to know its consumers (point 6).
- **Issue links of a forge, such as GitHub `Fixes owner/repo#1`.** The repos keep their work in agent-backlog, not in forge issues.
- **No check of the ids.** A typo or a made-up id would pass, and the rule would hold only on paper.
- **A trailer of item ids checked in agent-backlog, with `none`.** This option was selected.

## Consequences

- A commit that changes a report runs nx in the packaged snapshot, as `ReleaseType` and `FixTest` do, and one agent-backlog process when the trailer names items.
- A machine without agent-backlog, such as CI, cannot make a commit that names items through the hook; the hook runs on the machines of the authors, where agent-backlog is installed.
- The tests use an agent-backlog on the PATH of the hook that answers `list --ids --json` from a file, since agent-backlog is not on npm and not installed in CI.
