# The preset hooks keep a repo on the newest release and guard what a commit message releases

Superseded in part on 2026-12-18 (#9300) for the options of `NewestRelease`. `init` writes `new NewestRelease({ scopes: ['@zukhruf'] })`, and the migration `merge-newest-release-scopes` (0.8.665) rewrites each `new NewestRelease({ scope: X })` that decisions 1 and 3 wrote, merging the steps that stand next to each other ([git-hooks ADR 0007](../../../git-hooks/docs/adr/0007-a-pre-push-step-brings-the-repo-to-the-newest-release-of-a-scope.md), amended on 2026-12-18).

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
