# A Claude Code mod project gets generate, typecheck and test, and generate asks no model

Status: Accepted 2026-12-17 (backlog #8921).

A Claude Code mod is a plugin whose hooks file has a `modules` key ("having it is what makes the plugin a mod", [Create a mod](https://code.claude.com/docs/en/plugins/mods/create)). Claude Code writes the types of a mod, `.claude-plugin/types/{claude-code,claude-code-tools,claude-code-mcp}/index.d.ts` and `tsconfig.json`, and a `tsconfig.json` in the plugin root that extends them when the plugin has none. Both are git-ignored, so typed lint and tsc of a fresh checkout or a pre-push snapshot have no types.

agent-plugin copies one Nx project for this into `apps/coding/mods` and `apps/personal/mods` (its `docs/copied-code.md` C18). Its `types` target runs `claude --plugin-dir apps/<plugin> -p 'Reply with OK.' --model claude-sonnet-5-5 …`: a paid Sonnet call on each cache miss. agent-backlog's `backlog-tickets` mod needs the same (agent-backlog #8889), which is the third copy in another repo. The research for #8921 (`~/.claude/scratch/research/zukhruf-8921-mod-project-inference.md`) measured, with Claude Code 2.1.351:

- `CLAUDE_CODE_PLUGIN_DIR_WATCH=1 claude --plugin-dir <plugin> -p /reload-plugins --tools '' --strict-mcp-config --setting-sources '' --no-session-persistence` prints `Reloaded: 1 plugin …`, writes the types and exits 0 in 0.32 s with no model request: `/reload-plugins` is a local command. `-p 'OK'` against a dead URL does not exit by itself (ab-8889 stopped it after 60 s).
- With no `CLAUDE_CODE_PLUGIN_DIR_WATCH`, the same run exits 0 and writes nothing (changelog 2.1.295: types are written "only where a mod is being developed").
- The first line of `claude-code/index.d.ts` is `// Written by Claude Code 2.1.351.`.
- With agent-plugin's `"hooks": "./mods/hooks/hooks.json"`, the types and the root `tsconfig.json` go to the plugin root `apps/coding`, not to `mods/`.
- With no `claude` on the PATH, Nx's `{ runtime: 'claude --version' }` input still hashes and the task runs, so the command must fail by itself.

Nx 24.1.1 replaces a target of an earlier plugin when a later plugin gives the same name with another `nx:run-commands` command: `isCompatibleTarget` is false, so no option, input or output of the earlier target is kept (`nx/dist/src/project-graph/utils/project-configuration/target-merging.js:318-334,510-524`).

## Decision

`@zukhruf/nx/mod` gives three targets to each project that owns a mod. It takes no options.

1. **Which roots.** A hooks file is a mod's when its JSON has a `modules` array and a plugin loads it: the plugin's `hooks/hooks.json`, or a path of any file name that the `hooks` field (a string or an array) of `.claude-plugin/plugin.json` names. The areas glob the manifests and read each hooks file by the path that a manifest gives, so a missing one is no mod. The owner is the nearest project root above the hooks file, by the rule of [ADR 0003](./0003-which-roots-get-targets.md), and it must be the plugin root or a folder inside it. The area never returns a root that is not a project, so a mod with no `project.json` gets no project. Claude Code does not load a plugin with two mods hooks files (measured with 2.1.351), so the mod area stops the graph with "a plugin has one mods hooks file", naming the plugin and both files; the test area only skips their project.
2. **`generate`** runs `src/mod/scripts/generate.ts` in the project root with the plugin root. The script reads `claude --version`, deletes `.claude-plugin/types/`, runs the command above with `CLAUDE_CODE_PLUGIN_DIR_WATCH=1`, and fails unless `claude-code/index.d.ts` starts with `// Written by Claude Code <version>.`. A missing `claude` fails with "needs the claude CLI on the PATH". The session also gets `ANTHROPIC_BASE_URL=http://127.0.0.1:9` and `ANTHROPIC_API_KEY=invalid`: if a later Claude Code sent the prompt to a model, nothing would answer and nothing would be spent. It gets no `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX` or `CLAUDE_CODE_USE_FOUNDRY`, whose routes would pass by the base URL with the cloud's own credentials. It is cached. Its inputs are the plugin's manifest, the hooks file and `{ runtime: 'claude --version' }`; its outputs are `.claude-plugin/types` of the plugin root, and the plugin root's `tsconfig.json` only when Nx does not list it (git-ignored or missing). Claude Code keeps a plugin's own `tsconfig.json`, so a committed one is no output, which a cache replay would write over. The target is named `generate`, so the `targetDefaults` that `init` writes ([ADR 0019](./0019-a-task-that-reads-generated-code-runs-its-generator-first-and-hashes-its-output.md)) make `lint`, `typecheck`, `test` and `build` depend on it and hash its output, and the area adds no `dependsOn`.
3. **`typecheck`** runs `tsc -p tsconfig.json` in the project root, cached, with the inputs `default` and `{ dependentTasksOutputFiles: '**/*' }`, as the copies have it.
4. **`test`** runs `claude plugin test {projectRoot}`, cached, with the inputs `{projectRoot}/**/*`, the plugin's manifest and `claude --version`. The command reads the defaults of the manifest's `userConfig`, and in agent-plugin's layout the manifest sits above the project, so an edit of it must not replay a cached test.
5. **The test area gives a mod project no `node --test`.** A test of a mod imports `claude-code/testing`, which only `claude plugin test` gives. The test area reads the same mod rule (`src/mod/mods.ts`), so the result does not hang on the order of the two areas in `nx.json`.

## Considered Options

- **A model prompt against a dead URL, as #8921 first said.** REJECTED. It does not exit by itself and needs a timeout. `/reload-plugins` exits in 0.3 s. The dead URL and the invalid key stay as a guard.
- **The area makes the project from `.claude-plugin/plugin.json` or the hooks file, as agent-plugin's `tools/nx-plugin` does for `SKILL.md`.** REJECTED. `@nx/eslint/plugin` and `@nx/js/typescript` find projects only from `project.json` and `package.json`, so such a project gets no lint and the root lint ([ADR 0035](./0035-the-workspace-root-is-a-project-that-lints-the-files-no-other-project-holds.md)) does not skip it. It also breaks ADR 0003.
- **The copies' name `types`, with an inferred `dependsOn` on it for `lint` and `typecheck`.** REJECTED. ADR 0019 already makes every reader wait for `generate` in every repo that ran `init`.
- **The hook sources as inputs of `generate`, as the copies have `{projectRoot}/**/*`.** REJECTED. The generated files follow the CLI version and the manifests, so the copies ran Claude Code again on each edit of a hook.
- **`--disable-slash-commands`, as in the #8921 command.** REJECTED. `/reload-plugins` is then "not available"; the types are still written at plugin load, but only by accident of order.
- **The test area keeps giving `node --test`, and the mod area's `test` wins by its later place in `plugins`.** REJECTED. A workspace that lists the areas in the other order, or lists only the test area, would run the mod's tests on node:test, where `claude-code/testing` does not resolve.
- **A check of `claude` on the PATH before the tasks run.** REJECTED. [ADR 0013](./0013-a-target-names-the-tools-it-needs-and-a-hook-checks-them-before-ci-runs-tasks.md) was rejected on 2026-11-18; the target fails with its own message.

## Consequences

- A host lists `@zukhruf/nx/mod` after `@nx/js/typescript` and `@zukhruf/nx/test`, gives each mod a `project.json` with a name, and deletes the copied targets. agent-plugin deletes C18 of its copy ledger.
- A cache miss of `generate` costs one local Claude Code start, about 0.4 s, and no model call, no login and no network route.
- The tasks need `claude` on the PATH. Neither host has CI; their pre-push Build runs on a machine with Claude Code. A repo with CI would install `@anthropic-ai/claude-code`, whose bin Nx puts on the PATH of a task.
- A plugin with `dependencies` gets the types of each dependency plugin too, so their manifests would be inputs. No consumer has one; the area does not read them yet.
