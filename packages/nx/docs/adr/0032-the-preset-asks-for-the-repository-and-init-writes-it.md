# The preset asks for the repository, and init writes it

Tests changed on 2026-12-30 (#11966): of `repository.test.ts`, only "a repository that is there stays as it is" stays. Of the schema tests of `options.test.ts`, only the refusal of a preset repository that is not of GitHub stays. The test of `preset` stays.

Status: Accepted 2026-12-13 by the owner (#8030).

Decision-makers: the owner, who approved #8030: a required preset option and an optional init option, as for the license.

## Context

**A public library needs the repository of the workspace.** The `library` generator copies the root package.json `repository` into each public package, with the package folder as `directory`, because npm provenance refuses a publish whose `repository.url` is not the repository of the workflow (`library/generator.ts`). When the root has no `repository`, the generator stops: "A public package needs the repository of the workspace."

**No generator wrote it.** `nx new` writes no `repository` into the root package.json, and the preset and `init` added none. So the first `@zukhruf/nx:library --visibility=public` in each new workspace stopped. In neveragain, the owner added the root `repository` by hand and ran the generator again (#8030).

## Decision

1. `preset` requires `repository`: the GitHub URL of the repo, `https://github.com/<owner>/<repo>`. Its schema checks the URL with the pattern `^https://github\.com/[^/]+/[^/]+$`. There is no default: create-nx-workspace stops until it is given. `preset` passes it to `init`.
2. `init` takes `repository` as an optional option, with the same pattern. With it, `init` sets the root package.json `repository` to `{ "type": "git", "url": "<the URL>" }`. A `repository` that is there stays as it is, so a second run changes nothing. Without it, `init` changes nothing about the repository.
3. `library` keeps its refusal for a public package in a workspace with no root `repository`. Its message names both fixes: `nx g @zukhruf/nx:init --repository=https://github.com/<owner>/<repo>`, or a `repository` written into the root package.json by hand.

## Considered options

- **Read `git remote get-url origin` in `init`.** Rejected: the remote often does not exist when the preset runs. littlebit added its remote before the preset, and neveragain after it (#8030).
- **An optional preset option.** Rejected: a preset run without it leaves a workspace in which a public library cannot be generated, so the illegal state stays representable.

## Consequences

Each `create-nx-workspace --preset=@zukhruf/nx` command line now needs `--repository`. A workspace made before this change gets the root `repository` from `nx g @zukhruf/nx:init --repository=…`, as the refusal of `library` says.

## Confirmation

- `src/generators/init/repository.test.ts`: `init` with a repository writes `{ type: 'git', url }`; a repository that is there stays; `init` without it writes none; a second run changes nothing.
- `src/generators/preset/options.test.ts`: nx's `validateOptsAgainstSchema` refuses a preset with no `repository` and a URL that is not of GitHub, and refuses an `init` URL with a path below the repo.
- `src/generators/preset/generator.test.ts`: a public library generates right after the preset, with no hand edit, and copies the repository with its `directory`.
