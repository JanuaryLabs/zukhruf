# A package is named for its concept

Status: Accepted 2026-12-04 (backlog #7248).

Decision-makers: Ezz, on the ruling that the rule enforces (2026-12-04, on the split of agent-backlog: "don't use words like core or shared. decompose the packages.").

A package named `core`, `shared`, `common`, `utils` or `lib` names no concept. It takes the code that has no other home, it grows without a boundary, and every other package of the workspace comes to depend on it, so a change to it rebuilds and retests them all. Before this rule, only a review saw such a name.

## Decision

`manifest/no-grab-bag-package` joins `manifest/recommended`. It reports a `package.json` whose `name`, after the scope, is one of `core`, `shared`, `common`, `utils`, `util`, `lib`, `libs` and `helpers`. The message tells the author to name the package for the one concept it holds and to split it by concept when it holds more.

- **The whole last segment.** `@acme/core` is reported; `@acme/core-web`, `@acme/shared-config` and `@core/backlog` pass. A segment that adds a word names something more than the bag, and the scope names the owner, not the package.
- **Not the workspace root.** The root's name (`@acme/source`) names the repo, and nothing imports it. Every other `package.json`, in a workspace or not, is checked.

## Considered Options

- **Report a segment that contains a grab-bag word** (`core-web`, `shared-ui`). It would report names that do name a concept, such as `@acme/core-web` for the core web app of a product, and push authors to rename by a word list, not by concept.
- **Let a repo extend or shrink the list with an option.** No repo has asked; the list is the ruling. An option waits for a repo that needs one ([ADR 0004](./0004-option-factories.md)).

## Consequences

The measurement on 2026-12-04, over the tracked `package.json` files of mutex, agent-plugin, agent-backlog, deepagents, elt, context-compiler, meddit and sdk-it, found one package the rule reports: `@sdk-it/core` (`packages/core` of sdk-it). That repo gets an error when it takes this version.
