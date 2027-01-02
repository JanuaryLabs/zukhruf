# A commit names only the repos that its repo depends on

Status: Accepted 2027-01-02 (backlog #10499).

Decision-makers: Ezz, 2027-01-02, for the rule: a repo may name only itself and the repos that it depends on, whether public or private.

Agents write what they learned in one project into the docs, the decision records and the commit messages of another. In this public repo, 259 files held one of ten names of outside projects. Such a name tells readers about a project that they cannot see, and it makes a package name its host. Dependencies point from the host to the package (the Stable Dependencies Principle, Robert C. Martin, _Agile Software Development_, 2002), so a package does not name its hosts.

## Decision

The commit-msg step `NoOutsideNames` stops a commit that adds the name of an outside repo to its message or its content.

1. **The names come from agent-backlog**, `agent-backlog repos list --json`, so a new repo is covered with no edit here. With no agent-backlog on the PATH the step passes and says so, as `ConsumerItems` does ([ADR 0013](./0013-a-commit-that-changes-a-public-api-names-the-items-of-its-consumers.md)).
2. **The manifests and the install say what the repo depends on**: the `repository` field of each installed direct dependency of each staged `package.json`, and the name and the scope of the dependency itself. The manifests of HEAD count too, because the commit that removes a dependency has to name it. The option `uses` declares a repo that is used with no dependency, such as a tool or the other half of a copy that two repos keep alike. agent-backlog is always allowed, because the step runs it. The repo's own packages are allowed, as a package and an outside repo can have one name.
3. **A mention is a whole token**, as written or with its first letter in upper case. The package of a scope, `@scope/<name>`, and a module in a path, `sql/<name>.ts`, are not mentions. A name that is an ordinary word is a mention only as `<name>#<digits>` or `<parent folder>/<name>`. The npm package `word-list` says what a word is. It leaves out months such as April, so `Intl.DateTimeFormat` gives the months and the weekdays.
4. **The commit may not raise the number of mentions of a name**, over the contents and the paths of all its files. So an edited, moved or re-aligned old line passes. A kept line has the same mentions on both sides, so the step reads only the changed lines, from one `git diff-tree --patch --unified=0` in the snapshot.
5. **Each mention in the message counts**, also in a trailer: `Consumers` lists ids, which name no repo ([ADR 0013](./0013-a-commit-that-changes-a-public-api-names-the-items-of-its-consumers.md)).
6. **Only the message of a merge is judged**, as each merged commit answered for its own content. `StagedCommit.isMerge()` says whether a merge is in progress.

## Considered Options

- **A list of private names, kept by hand.** It is out of date as soon as a repo is added, and the list itself names the private repos in a public file.
- **The rule for public repos only.** The direction of the dependencies is the same in a private repo, so its packages do not name their hosts either.
- **A guard of the agent, before it writes a file.** It sees the tools of one agent, not a script, a person or another agent. It also cannot see the whole commit, so a moved line looks new.
- **Count the added lines.** It stops each edit of an old line that has a name, and each move of its file.
- **Each name as a plain token.** Several repos have a name that is an ordinary word, so the step would stop commits that name no repo.

## Consequences

- The names that the files already have stay until they are removed. The step only stops more of them.
- A commit that removes a mention from one file and adds one to another passes, also when the two texts are unrelated.
- A revert that brings back a removed name is stopped.
- A repo whose name is a word can be named in plain text, and the step does not see it.
- A file that `.gitattributes` marks as binary (`-diff`) is not read, as git shows no lines of it.

## Confirmation

- `src/no-outside-names.test.ts` runs the step on staged commits.
- Measured on 150 commits of this repo before the step was written: the plain rule stops 78, without the ordinary words 29, and with the declared repos 25.
- An agent that did not write the step judged 40 of its 77 stops, drawn at random from 1,350 commits of nine repos, on 2027-01-02: 21 were right and 19 wrong. Most wrong ones were a package of the repo with the name of an outside repo; then a copy or a tool that two repos share, and the removal of a dependency. The step now knows the first and the last, and `uses` declares the second. After that, 20 of the 22 stops that are left of the 40 are right. The same 40 commits showed the causes, so this is not a measurement on new commits.
- Measured with the step on the last 150 commits that are not merges, on 2027-01-02, with no `uses`: it stops 16. A separate script that counts the same names found the same number of commits for each name.
- Time on this repo: 0.3 s to open the snapshot, which the steps of one hook share, 0.13 s for agent-backlog, and 0.07 s for the rest on an empty diff. On the diffs of those 150 commits, the work after the snapshot and agent-backlog took 12 ms in the median and 116 ms at most.
