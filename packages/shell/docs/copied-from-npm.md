# Code copied from npm

npx reads its words in a pass of its own before npm reads them. npm does not export that pass: it is the top of `bin/npx-cli.js`, which runs npm when it ends, and npm's package exports only its entry point. So this package copies the pass. Everything else is read from npm's own packages: `nopt` parses the words over the types and shorthands of `@npmcli/config`'s definitions (`getTypesFromDefinitions`), as npm's `Config.loadCLI` does.

The copy has one place in this package, so the Rule of Three counts one place. A change of the pass in npm is mirrored here. The source is npm 12.2.3, the npm that `@npmcli/config` 11.2.1 ships with.

## Copied with changes

**npm `bin/npx-cli.js`, lines 9-123 (the sets `removedSwitches`, `removedOpts`, `switches` and `opts`, and the loop that puts `--` before the first word no option takes) → `src/npm-exec.ts` (`npxArgv` and the sets `REMOVED_SWITCHES`, `REMOVED_OPTS`, `REMOVED`, `NPX_SWITCHES` and `NPX_OPTS`).**

- The pass edits an array of the words that follow `exec`, not `process.argv`, so the loop starts at index 1 where npx starts at index 3.
- Each word the pass gives npm keeps the index of the word it came from, or null for `exec` and the `--` it adds, so the walk can give the command its own words.
- A shorthand is looked up among the object's own keys (`Object.hasOwn`), so `--constructor` is not a shorthand. npx crashes on it, and npm runs nothing either way.
- npx prints a message for each removed option it drops; the copy drops it silently.
- `!/^-/.test(process.argv[i + 1])` reads `undefined` as the text `undefined` after the last word; the copy reads a missing word as one that does not start with `-`, which is the same.

**npm `lib/commands/exec.js`, `if (call && args.length) throw this.usageError()` → `src/npm-exec.ts` (`npmExec`).**
npm runs nothing when `--call` comes with a command. The copy returns null there, unless the script's value is unknown: it may start with `-`, and nopt then reads it as an option, so the command after it may run (`unknown-option`).

**@npmcli/config `lib/index.js`: `internalEnv`, the check of `loadCLI` that refuses a shorthand of two or more letters after one `-`, the `abbrevHandler` that throws, and `checkUnknown` → `src/npm-exec.ts` (`INTERNAL`, `npmExec`, `parse`, `unknownKey`).**
npm 12's `BaseCommand.validateCli` throws `EUNKNOWNCONFIG` for each key `checkUnknown` collects from the command line; `exec` allows no key of its own. npm 11 warns for each and runs the command, and expands an abbreviation and runs past a shorthand of two letters (npm 11.21.3, probed 2026-12-16). The walk cannot know which npm runs, so the copy gives `unknown-option` for each of them, and looks a key up among the definitions' own keys.

**npm `lib/utils/cmd-list.js` (`deref`) → `src/npm-exec.ts` (`EXEC`).**
The words that `deref` turns into `exec`: `exec`, its alias `x`, and `exe`, its only abbreviation that no other command shares. npm's package does not export `cmd-list.js`.

**npm `lib/npm.js`, `#load` and `exec` (`--versions` and `--version` on the command line, and `usage`, run no command) and the test for workspaces → `src/npm-exec.ts` (`npmExec`).**
The workspace rule is not copied: npm runs exec in the workspace that holds its folder (`ignoreImplicitWorkspace` is false for exec) or in one a config names, so the walk gives every command npm runs a folder it does not know.
