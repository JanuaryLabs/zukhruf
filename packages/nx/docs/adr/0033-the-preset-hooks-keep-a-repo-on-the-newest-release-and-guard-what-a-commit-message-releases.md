# The preset hooks keep a repo on the newest release and guard what a commit message releases

Tests changed on 2026-12-30 (#11966): the test of the order of the steps that `init` writes and the file `add-preset-hook-steps.test.ts` are deleted. `add-api-report-checks.test.ts` still shows that a commit-msg with some of the steps gets only the others, and that one with no `commitMsg` of `@zukhruf/git-hooks` stays and is named in a next step.

Superseded in part on 2026-12-18 (#9300) for the options of `NewestRelease`. `init` writes `new NewestRelease({ scopes: ['@zukhruf'] })` (since 2026-12-30 `['@zukhruf', '@testrig']`, #9618), and the migration `merge-newest-release-scopes` (0.8.666) rewrites each `new NewestRelease({ scope: X })` that decisions 1 and 3 wrote, merging the steps that stand next to each other ([git-hooks ADR 0007](../../../git-hooks/docs/adr/0007-a-pre-push-step-brings-the-repo-to-the-newest-release-of-a-scope.md), amended on 2026-12-18).

Amended on 2026-12-25 (#8498) for the targets of `Build` in decision 1. `Build` proves only the targets that it names, and `init` named `build` and `api-report`, so a bump that turned the typecheck or the lint red reached the remote: in tokenshare (2026-12-15), elt (2026-12-16, with no `Build` at all), agent-backlog and capricious (2026-12-24). `init` now writes `targets: ['lint', 'typecheck', 'build', 'api-report']`, as zukhruf's own hook has them. `lint` is named although the `typecheck` of `init` depends on it, because a project with a lint and no typecheck, such as the workspace root, is linted only when the target is named. `typecheck` also depends on `format:check`, so an unformatted file stops a push too. The migration `prove-lint-and-typecheck-before-push` brings both targets to the `Build` that runs `build` in the hooks written before. It adds no `Build` to a hook that has none, and gives a next step: elt adds its own (elt #8043). The commit of the bump still goes on the local branch before `Build` judges it on the next push ([git-hooks ADR 0007](../../../git-hooks/docs/adr/0007-a-pre-push-step-brings-the-repo-to-the-newest-release-of-a-scope.md), decision 8), so a red bump stops there and needs a fix before a push goes out. In a repo with a Postgres db package, `typecheck` runs `migrate:check`, so a push that misses the cache needs Docker ([ADR 0018](./0018-migrate-check-diffs-the-migrations-on-a-shadow-database-that-it-makes.md)). A push takes longer: recorded pushes took 6.5 s in capricious, whose hook had `typecheck`, and 201 s in deepagents, whose hook has all four targets, with 15 lints that the cache did not hold. A repo that is red already stops at its next push. Accepted by Ezz on 2026-12-26: asked "may generated pre-push hooks also run lint, typecheck and format check, with a migration?", he chose "Go".

Status: Accepted 2026-12-13 by the owner (#8071).

Decision-makers: the owner, who approved all three steps of #8071 on 2026-12-13: "All three".

## Context

**Repos made with the preset stay on old releases.** A survey of the owner's GitHub repos on 2026-12-13 found 28 repos with `@zukhruf/git-hooks`. Only capricious installs the newest release, 0.8.485; the other 27 lag behind it. capricious runs `NewestRelease` on pre-push, which moves the `@zukhruf` pins to the newest release and runs the `@zukhruf/nx` migrations in a commit of its own ([git-hooks ADR 0007](../../../git-hooks/docs/adr/0007-a-pre-push-step-brings-the-repo-to-the-newest-release-of-a-scope.md)). `init` wrote no `NewestRelease`, so a repo got a new release, and the migrations that bring it a change of generated output (ADR 0017), only when someone ran `nx migrate` by hand. The survey filed one item for each lagging repo, #8041 to #8070.

**A `!` in a subject publishes a major version.** The `npm-release` generator (ADR 0031) makes each push of a library repo publish to npm. nx release reads a `!` before the `: ` of a subject, or `BREAKING CHANGE:` in a body, as a breaking change and makes a major version of it: in a repo on 0.x, a 1.0.0. `NxReleaseScope` keeps the scope that nx release reads, but it lets such a message through. zukhruf's own `.husky/commit-msg.ts` runs `NoBreakingChange` for this.

**Attribution trailers are kept out of every repo.** The owner's rule for every repo is that a commit carries no `Co-authored-by` or `Claude-Session` trailer. Only an agent hook enforced it, so a commit made outside an agent session, or by an agent without that hook, could carry one. zukhruf's own `.husky/commit-msg.ts` runs `NoAttributionTrailer` for this.

## Decision

1. `init` writes `.husky/pre-push.ts` with `prePush([new MergeUpstream(), new NewestRelease({ scope: '@zukhruf' }), new Build({ env: { NODE_ENV: 'production' } })])`. `NewestRelease` comes after `MergeUpstream` and before `Build`, as the git-hooks README asks: it bumps the merged branch, and `Build` then proves the bump commit with the rest.
2. `init` writes `.husky/commit-msg.ts` with `commitMsg([new NxReleaseScope(), new NoBreakingChange(), new NoAttributionTrailer()])`.
3. The migration `add-preset-hook-steps` brings both to the repos that ran `init` before (ADR 0017). In a `.husky/pre-push.ts` that calls `prePush([…])` of `@zukhruf/git-hooks`, `NewestRelease` joins the import, and `new NewestRelease({ scope: '@zukhruf' })` goes right after `new MergeUpstream()`, or first in a hook without it. In a `.husky/commit-msg.ts` that calls `commitMsg([…])`, `NoBreakingChange` and `NoAttributionTrailer` join the import and go last. A step that the hook names already stays where it is, with its own options. A hook with no such call stays as it is and is logged, and a repo without the file gets none.

## Considered options

- **Add the steps to each repo by hand, one item per repo.** Rejected: the survey shows that per-repo setups drift. 27 of 28 repos missed a step that one repo had, and each new repo would start without it again.
- **Also write `Codegen`, `DocsReminder` or `AffectedTestBuild` in the preset.** Rejected: each of them runs in one repo today. A step goes into the preset when the knowledge it encodes is needed by every repo; one repo is strike 1 of the Rule of Three.

## Consequences

The first push of a repo after this migration can stop once: `NewestRelease` commits the bump and asks for a second push. A repo then follows each `@zukhruf` release on its next push, with the `@zukhruf/nx` migrations of that release, so items #8041 to #8070 reduce to one `nx migrate` each.

`NewestRelease` ships in the preset only after git-hooks #7710: before it, the step stopped every push when a new release raised a peer minimum that the repo pins below.

A commit with a `!`, `BREAKING CHANGE:` or an attribution trailer stops in each repo made with the preset, as it does in zukhruf.

## Confirmation

- `src/generators/init/generator.test.ts`: `init` writes the three pre-push steps and the three commit-msg steps in this order.
- `src/migrations/add-preset-hook-steps/add-preset-hook-steps.test.ts`: the hooks that `init` wrote before become the code that `init` writes now; `NewestRelease` goes first in a pre-push without `MergeUpstream`, before `Build`; a commit-msg with one of the steps gets only the other; hooks that name every step, a second run and a repo without hooks change nothing; a commit-msg with no `commitMsg` of `@zukhruf/git-hooks` stays and is logged.
