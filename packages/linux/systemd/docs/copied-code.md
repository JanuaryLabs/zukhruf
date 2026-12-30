# Code copied in this package

The Rule of Three counts places, not packages. A fix in one copy goes into each other copy, and the commit names the files.

## The image of a test server under a tag that hashes its recipe (test helper)

**`serverImage` in `packages/sqlserver/src/sqlserver.ts` of the testrig repo → `OidcIssuer.image` in `packages/oidc/src/index.ts` of the testrig repo → `imageRecipe` and `machineImage` in `packages/linux/systemd/src/testing/machine.ts`.**
Each one reads a Dockerfile, hashes it, pulls the base and builds through `testbed.image()` under `<name>:<hash>`, with the first 12 characters of a SHA-256. A new recipe thus gives a new tag, because `testbed.image()` never builds a tag that the engine has. In `machine.ts`, `imageRecipe` reads and hashes, and `machineImage` pulls and builds. `scripts/images.ts` takes the same recipe and builds the same tags with `docker buildx bake` before the tests, as `.github/actions/sqlserver-image` does for SQL Server. What differs:

| Place            | What the hash covers                                    | The base images that it pulls                            | Platform                               |
| ---------------- | ------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------- |
| `sqlserver.ts`   | The Dockerfile                                          | The one of the `FROM` line                               | Gives one to the pull and to the build |
| `oidc-issuer.ts` | The path and the text of each file of the build context | The one of the `FROM` line                               | None                                   |
| `machine.ts`     | The Dockerfile and its build arguments                  | The two that the build arguments name, `BASE` and `NODE` | None                                   |

This is the third place, so the rule asks for one home. `@zukhruf/testing` held a peer's uncommitted work on 2026-12-24, so the extraction is a change of its own (backlog #10279). Until then, mirror every fix in all three and name the three files in the commit.

## A generated file from pinned sources, with `--check`

**`packages/shell/scripts/grammars.ts` → `packages/linux/systemd/scripts/directives.ts`.**
Both read the files of an owner at a tag, compare each with a pinned SHA-256, write one TypeScript file, and with `--check` fail when that file differs or when a newer release gives something else. What differs: `grammars.ts` has many owners with mirrors, retries a download and keeps a cache. `directives.ts` has one owner, does none of these, and also asks the programs of a systemd in a container. Mirror a fix of the shared part in both and name both files in the commit. A third place moves it into one home (backlog #10396).

## The bytes of a character as `\xNN`

**The replacement in `escape` in `packages/linux/systemd/src/names.ts` → the one in `cEscaped` in `packages/linux/systemd/src/render.ts`.**
Both write each byte of a character in UTF-8 as `\x` and two digits. What differs: which characters each one escapes, and `cEscaped` has the short forms `\n`, `\r` and `\t`. Mirror every fix in both and name both files in the commit. A third place moves it into one home (backlog #10763).

## The type of an absolute path

**`AbsolutePath` and `isAbsolutePath` in `packages/macos/launchd/src/job/absolute-path.ts` → `AbsolutePath` and `isAbsolutePath` in `packages/linux/systemd/src/names.ts`.**
The type and the function are the same. The comment of the type names systemd, which expands no `~`. Mirror every fix in both and name both files in the commit. A third place moves the two into one home (backlog #10764).

## The properties that `systemctl show` prints

**`hasEach` and `printedProperties` in `packages/linux/systemd/src/manager.ts` → `hasEach` and `printedProperties` in `packages/linux/systemd/src/unit.ts`.**
The two functions are the same in both. What differs is for a name with no line: a unit has lists that systemd prints on no line when they are empty, so `unit.ts` gives `''`, and `Manager.show` rejects. Mirror every fix in both and name both files in the commit. A third place moves the read into one home (backlog #10765).

## A list of words that `systemctl show` quotes

**The read of the words in `LocalManager.unitPath` in `packages/linux/systemd/src/local-manager.ts` → the one in `UnitView.related` in `packages/linux/systemd/src/unit.ts`.**
Both take a word in double quotes without the quotes, and each character after a `\` as it is. What differs: `unitPath` keeps the words that are absolute paths, and `related` rejects for one that is no name of a unit. Mirror every fix in both and name both files in the commit. A third place moves the read into one home (backlog #10766).

## The words of a log level

**`LOG_LEVELS` in `packages/linux/systemd/src/manager-settings.ts` → `LOG_LEVELS` in `packages/linux/systemd/src/service.ts`.**
The words are the same, and the type `LogLevel` checks both lists. A third place moves them into one home (backlog #10767).

## The grammar of the name of a unit

**`isLoadableName` in `packages/linux/systemd/src/unit.ts` → `checkFileName` in `packages/linux/systemd/src/unit-file.ts`.**
Both follow `unit_name_is_valid()` of systemd: the characters, the first one, and 255 as the limit. What differs: `checkFileName` asks for one unit type, takes a template, because a template has a file, and throws. `RenderedUnitFile` in the same file calls it for each unit file class, and `unit-directory.ts` imports it. Mirror every fix in both and name both files in the commit. A third place moves the grammar into one home (backlog #10768).

## At least one key of a type

**`OverrideSettings` in `packages/model-middleware/src/merge-objects.ts` → `AtLeastOne` in `packages/linux/systemd/src/unit-file.ts`.**
Both ask for one or more keys of a type with optional keys. What differs: `AtLeastOne` leaves the required key out of the optional rest (`Partial<Omit<T, K>>`), and `OverrideSettings` does not (`Partial<Settings>`). `service-file.ts`, `timer-file.ts` and `path-file.ts` import it. Mirror every fix in both and name both files in the commit. A third place moves it into one home (backlog #10769).

## The file of a job or a unit on the disk

**`write`, `holds`, `labels` and `#denied` of `JobFile` in `packages/macos/launchd/src/job/job-file.ts` → `write`, `holds` and `bytes` of `WrittenDirectory`, `installed` of `UnitDirectory` and `permitted` in `packages/linux/systemd/src/unit-directory.ts`.**
Both make the folder and replace the file in one step with mode 0644, compare the bytes, list the names in the folder, and turn `EACCES` and `EPERM` into the `PermissionDeniedError` of their package. What differs: systemd compares bytes and not text, lists regular files only, because a link is a mask or belongs to somebody else, and also turns a refused read into that error. Mirror every fix in both and name both files in the commit. A third place moves it into one home (backlog #10770).

## The wait for a file lock

**`KeyLocks.acquire` in `packages/single-flight/src/key-lock/key-locks.ts` → `LocalManager.#lock` in `packages/linux/systemd/src/local-manager.ts`.**
Both make the folder, open a `FileLock`, try it with `poll()` until it is free, close the handle when the signal ends the wait, and give a `Disposable`. What differs: `#lock` has one file for each manager, a fixed interval, and no signal when the caller gives none. It first makes the file with `createExclusive()`, whose error tells a folder that the process may not write. Mirror every fix in both and name both files in the commit. A third place moves the wait into `FileLock` (backlog #10771).

## The key in front of the words of a refusal

**The `catch` of `sectionLines` in `packages/linux/systemd/src/render.ts` → the one of `assignments` in `packages/linux/systemd/src/assignment.ts`.**
Both put `<key> of [<section>]: ` before the message of a `RangeError`, because an encoder does not know its key, and give each other error on as it is. Mirror every fix in both and name both files in the commit. A third place moves it into one home (backlog #10772).

## The public verbs of a service, a slice and a scope

**`kill`, `setProperties`, `freeze` and `thaw` of `Slice` in `packages/linux/systemd/src/slice.ts` → those of `Scope` in `packages/linux/systemd/src/scope.ts` and of `Service` in `packages/linux/systemd/src/service.ts`.**
Only the declarations are copies. `freeze` and `thaw` are in these three places. `kill` is in four: `ProcessUnit` in `packages/linux/systemd/src/unit.ts`, the base of a service, a socket, a mount and a swap, also declares it, and `Service` overrides it, because its parameters allow more. `setProperties` with limits is in five: `Socket` in `packages/linux/systemd/src/socket.ts` and `Mount` in `packages/linux/systemd/src/mount.ts` declare it too. All five override the one of `UnitView`, which takes no limit. What the verbs do is once, in `sendSignal`, `setLive` and `setFreezer` of `UnitView` in `packages/linux/systemd/src/unit.ts`: change it there. A class has one base, and the three have none with only these verbs: a scope cannot be started, a service has `clean`, and `UnitView` is also the base of a timer and of a device, which have none of these verbs but a `setProperties` with no limits.

## The verbs that a scope shares with a unit that a caller can start

**`stop` and `resetFailed` of `StartableUnit` in `packages/linux/systemd/src/unit.ts` → those of `Scope` in `packages/linux/systemd/src/scope.ts`.**
The parameters and the bodies are the same: each passes its verb and its flags to `run` of `UnitView`. What differs is the comment of each verb. `Scope` extends `UnitView` and not `StartableUnit`, because nothing can start a scope by its name. Mirror every fix in both and name both files in the commit. A third place moves the two verbs into one home (backlog #11100).

## The reload of a service and of a mount

**`reload` of `Service` in `packages/linux/systemd/src/service.ts` → `reload` of `Mount` in `packages/linux/systemd/src/mount.ts`.**
The parameters and the body are the same. What differs is the comment: a service runs `ExecReload=` or gets a signal, and a mount is mounted again with the options of its file. Their base, `ProcessUnit`, is also the base of a socket and of a swap, which have no `reload`. Mirror every fix in both and name both files in the commit. A third place moves it into one home (backlog #11099).

## The state of a unit file that systemctl cannot read

**`UnitFileTree.#state` in `packages/linux/systemd/src/unit-file-tree.ts` → `UnitFiles.#stateAfter` in `packages/linux/systemd/src/unit-files.ts`.**
Both ask `UnitFiles.state()`, give `bad` when the program failed, and give each other error on as it is. What differs: `#state` makes a `UnitFiles` of its tree and takes a `UnitFileName`, and `#stateAfter` asks its own object, takes a `UnitName`, and runs only after a verb failed. Mirror every fix in both and name both files in the commit. A third place moves the read into one home (backlog #11098).

## The run of `systemctl` with no manager

**`DiskImage.systemctl` in `packages/linux/systemd/src/disk-image.ts` → `UnitFileTree.systemctl` in `packages/linux/systemd/src/unit-file-tree.ts`.**
Both run `systemctl` through `completeSystemdProgram()` with the options that name the place, then `UNATTENDED`, then the verb, with no variables of their own, and give the stdout. What differs: the options, and `UnitFileTree` first checks that no symlink leads out of the tree. Mirror every fix in both and name both files in the commit. A third place moves the run into one home (backlog #10774).

## The links in the other place of a file that goes

**`LocalManager.uninstall` in `packages/linux/systemd/src/local-manager.ts` → `UnitFileTree.uninstall` in `packages/linux/systemd/src/unit-file-tree.ts`.**
Both disable a unit also with the options of the other folder of an install (`/etc` and `/run`) when that folder has no file of its name, because a link there would point at nothing. What differs: a manager asks `show` which instances have a file of their own and enables these again, and a tree asks `list-unit-files`, leaves these alone, and disables a file that systemctl cannot parse only when it is gone. Mirror every fix in both and name both files in the commit. A third place moves the rule into one home (backlog #10776).
