# The preset asks for the license and its holder, and init writes the push switch only when asked

Status: Accepted 2026-12-04 by the owner (#7093, #7092).

## Context

**The license.** `nx new` writes `"license": "MIT"` into the root package.json of every workspace (`@nx/workspace` 24.0.6, `files-integrated-repo/package.json__tmpl__:4`), and the preset kept it. No generator wrote a `LICENSE`. So a new repo looked as if its license was decided when nobody had decided it. The owner picks the license of each repo: elt is Apache-2.0; zukhruf, deepagents and sdk-it are MIT. zukhruf and elt have a root `LICENSE`; meddit and neveragain had none (neveragain chose MIT on 2026-12-03 and still had no `LICENSE`). The `library` generator copies the root `license` into each package (ADR 0028), so the unchosen value spread.

**The push switch.** The push policy of 2026-11-18 lets an agent commit and push without asking only in a repo that opts in, with its own committed `.claude/settings.json`: `env.SHARED_CHECKOUT = "1"` and `Bash(git commit:*)` and `Bash(git push:*)` in `permissions.allow`. Global settings never name a repo. zukhruf, meddit, elt and neveragain each wrote that file by hand (strike 4), because no generator wrote a `.claude/` file. The auto-mode classifier refuses an agent that writes its own permission file, so the owner approved each copy by hand.

## Decision

1. `preset` requires `license` (`"MIT"` or `"Apache-2.0"`) and `copyrightHolder`. There is no default: create-nx-workspace stops until both are given.
2. `init` takes `license` and `copyrightHolder` as optional options, together or not at all; one without the other is an error. With them, it sets the root package.json `license` and writes a root `LICENSE` with the standard full text of that license, the current UTC year and the holder. A `LICENSE` that is there stays as it is. Without them, `init` changes nothing about licenses. `preset` passes both to `init`.
3. The MIT text has the shape of zukhruf's `LICENSE` (`MIT License`, a blank line, `Copyright (c) <year> <holder>`). The Apache-2.0 text is the Apache License 2.0 as apache.org publishes it, with the copyright line of its appendix filled in, as elt's `LICENSE` has it. Each text is a string in a `.ts` module (ADR 0009 decision 8).
4. `preset` and `init` take `agentsMayPush` (boolean, default `false`). When it is `true`, `init` merges `env.SHARED_CHECKOUT = "1"` into `.claude/settings.json` and adds `Bash(git commit:*)` and `Bash(git push:*)` to `permissions.allow` when they are missing. It keeps every other key, and a second run writes nothing. When it is `false` or absent, `init` writes no file and removes nothing.
5. The option is one switch: `SHARED_CHECKOUT` and the two permissions come together, as the push policy names them.

## Considered options

- **Any SPDX id, with its text from a license-text package.** Rejected by the owner: the repos use two licenses, MIT and Apache-2.0, so two strings serve them without a dependency.
- **Two options, one for `SHARED_CHECKOUT` and one for commit and push.** Rejected by the owner: the policy of 2026-11-18 names the three keys as one opt-in, so two options would allow a state the policy does not have.
- **Keep the `MIT` of `nx new` as the default.** Rejected: it is the default that #7093 found, a value that looks chosen when nobody chose it.
