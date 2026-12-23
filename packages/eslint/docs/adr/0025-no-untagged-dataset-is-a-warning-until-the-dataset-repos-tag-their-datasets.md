# no-untagged-dataset is a warning until the dataset repos tag their datasets

Superseded in part on 2026-12-23 for the severity and the end of the message. `zukhruf/no-untagged-dataset` is an error, also for a repo with an untagged dataset, and its message no longer says that it is a warning ([ADR 0031](./0031-every-rule-ships-as-an-error-and-two-stay-warnings-until-zukhruf-has-no-finding-of-theirs.md)).

Status: Accepted 2026-12-19 (backlog #9426).

Decision-makers: Ezz, on the rule and on the way it is enforced. On 2026-12-19 he said "adhere to huggingface format from day zero and make sure if there are some intricacies to force this somehow through package or rules", and he chose "Generator + lint rule" for the check. When a rule that also checked the card could not ship, he chose "A: split by owner" the same day. The zukhruf session of 2026-12-19 that built the rule decided the cases that the ruling did not name. They are in [Decision](#decision).

A dataset in Ezz's repos is a Hugging Face dataset: a folder with a `README.md` card whose YAML front matter names its configs, the splits of each config and the data files of each split. `datasets.load_dataset` reads that card, and `DatasetCard` of `@zukhruf/evals/hugging-face` parses and writes it. On 2026-12-19 two repos had started their own format instead. ladder's `packages/dataset` keeps a `tests.jsonl` and a `splits.json`, copied from offers-evals' `packages/dataset`, which keeps a promptfoo `tests.jsonl` with no card. A new dataset started from either copy carries the format on. A memory did not stop the copy. A check does.

The first draft of the rule checked the card too, with `DatasetCard`. It could not ship: zukhruf lints with the source of `@zukhruf/eslint`, which Nx loads before any build, so a workspace package that a rule imports resolves to its `dist` and breaks every Nx command in a fresh clone ([ADR 0003](./0003-the-workspace-lints-with-source.md)). The check is split by owner. This rule checks the tag. `@zukhruf/evals` checks the card of a dataset folder, and `@zukhruf/nx` runs that check as a target of each project tagged `type:dataset` (#9426 steps 1c and 1d).

What marks a dataset was measured on 2026-12-19. A project that commits data files is not one: zukhruf had 8 folders of fixtures or notes with `.jsonl` or `.csv` files and deepagents had 5 research folders, against 3 real datasets (ladder `packages/dataset`, offers-evals `packages/dataset` and `packages/ipay-dataset`). Each real dataset was named `…dataset`: `@ladder/dataset`, `@offers-evals/dataset`, `@offers-evals/ipay-dataset` and `@agent-backlog/eval-dataset`. `@agent-backlog/datasets`, plural, is a library that reads datasets.

## Decision

`zukhruf/no-untagged-dataset` is a rule of the `nx-project-json` config, at `warn`. A project whose package name (without its scope), project name or folder is `dataset` or ends in `-dataset`, and that has no Nx tag `type:dataset`, is reported. The message quotes the name that marked the project and says that the dataset target of `@zukhruf/nx` checks the card of each tagged project. The tag is what the target selects on, so a dataset without it is never checked.

The session decided these cases:

- **The name is `no-untagged-dataset`.** The rule checks a tag, not a card, so the draft's name `no-dataset-without-hf-card` would promise a check that the rule does not make. The name follows the `no-…` form of the family, as `no-unpinned-hf-download` does.
- **A project is checked once.** The rule runs on the `project.json`, or on the `package.json` when the folder has no `project.json`. Tags are read from both, as Nx reads them.
- **A project is named as Nx names it**: the `name` of its `project.json`, then of its `package.json`, then its folder.
- **The rule imports no workspace package and runs no process.** It reads the manifests with `node:fs`, as the other rules of the family do.

## Considered Options

- **Check the card in the rule, with `DatasetCard`.** It breaks every Nx command in a fresh clone of zukhruf ([ADR 0003](./0003-the-workspace-lints-with-source.md)). This option was not selected.
- **Copy the card logic into `@zukhruf/eslint`.** The knowledge of the Hugging Face card would live in two packages, and they would drift. This option was not selected.
- **Reverse ADR 0003: import by name, and build first.** It brings back the options that ADR 0003 rejected: a `prepare` build, a `lint` dependency on the build, and a rebuild before the editor sees a rule edit. This option was not selected.
- **Every project that commits a data file is a dataset.** On 2026-12-19 this reported 13 folders of fixtures, notes and research against 3 real datasets. This option was not selected.
- **`error` now.** ladder (#9425), offers-evals (#9427, `packages/dataset` and `packages/ipay-dataset`) and agent-backlog (#9442, `apps/eval/dataset`) have untagged datasets, so their lint would fail on the next update of `@zukhruf/eslint`. This option was not selected.

## Consequences

- Each repo that extends `zukhruf/nx-project-json` shows the warnings when it installs the release. No lint fails. The warnings are expected in ladder `packages/dataset` (#9425), offers-evals `packages/dataset` and `packages/ipay-dataset` (#9427), and agent-backlog `apps/eval/dataset` (#9442), which only needs the tag.
- The config sets the rule to `error` when #9425, #9427 and #9442 are done. Each message ends "This rule is a warning now, and it becomes an error soon."
- The rule does not check the card. A tagged project is checked by the dataset target of `@zukhruf/nx`, which runs the check of `@zukhruf/evals` (#9426 steps 1c and 1d).
- A dataset that is neither tagged nor named `…dataset` is not checked.

## Confirmation

- `src/nx-project/no-untagged-dataset.test.ts` lints manifests of fixture workspaces. It proves that a project named `…dataset` without the tag is reported by its package name, by its project name and by its folder, each with the name that matched; and that a dataset tagged in a `project.json` or in the `nx` key of a `package.json`, a `…datasets` library and an unrelated project pass. The seven tests passed on 2026-12-19.
