# `verify()` gives each line of systemd, labelled by its shape, and is no step of an install

Tests changed on 2026-12-29 (#11961): of the tests that this document names, these stay: "verify() gives the file and the line of what systemd ignores, also in a drop-in, once, and [] for good files, whatever the umask", "verify() rejects, and never gives [], when systemd-analyze comes to no unit, fails with no line or prints another dump, and takes no log variable from env", "verify() rejects for a drop-in that no unit of the call reads, and the error has its path and no value of a file, and gives the lines of a unit that systemd refuses first" in `src/systemd-analyze.test.ts`. The others are deleted. No test shows any more the label of a line about a file of the machine.

Status: Accepted 2026-12-25 (backlog #10186).

Decision-makers: the session of #10186, from the probes and the source of systemd, and from the tools that run `systemd-analyze verify`.

`SystemdAnalyze.verify()` runs `systemd-analyze verify` (systemd-analyze(1)) on files that nobody installed yet. The program loads the units as a manager does, and prints what it refuses, ignores or changes. It loads them among the units of the machine, so it also prints lines about other units: a broken dependency, a typo in a drop-in of the machine, a symlink with a wrong suffix.

A caller wants to know what is wrong with its own files. The output does not say it reliably:

- **The exit code is no answer.** It is 0 for a `RuntimeMaxSec=` that systemd ignores. It is 1 when the only typo is in a `service.d` drop-in of the machine.
- **Some lines name nothing.** "Unknown BPF delegate option, ignoring: x" has no file and no unit.
- **A value can imitate a line.** systemd expands `\n` in a value such as `Environment="x\nUnit real.service not found."`, quotes the value in its message, and starts a new line there. The second line then looks like systemd's own words.

The first form of `verify()` in #10186 decided which lines were about the caller. It needed systemd's rules for aliases, templates and name prefixes, and it read the sentences of the messages. Each review found a new case where it was wrong. One was a `[]` for a unit that had a problem, behind a chain of aliases.

## Decision

**`verify()` gives each line that systemd prints at its default log level, labelled only by the shape of the line, and the host filters.** It does not say which lines are about the caller.

1. **The label is what the line itself names.** A `Problem` has an `about`:
   - `'file'`: a path and a line number, for a file of the call.
   - `'machine file'`: a path and a line number, for another file.
   - `'unit'`: the line starts with the name of a unit. For an alias, it is the real name.
   - `'nothing'`: all other lines.
2. **The caller names each unit to load.** `units` has unit files, and names of units that the machine has. For a drop-in for `user-.slice`, the caller names a unit that reads it, such as `user-1000.slice`. The package has no rule that finds one.
3. **A file of the call that systemd did not read is a `RangeError`.** systemd says nothing about such a file. The debug dump of systemd names the files that it read for each unit, so systemd answers, and not a rule of the package.
4. **An answer that cannot be told is a rejection, and not `[]`.** `verify()` rejects when systemd came to no unit, when it failed and printed no line, and when the dump does not fit the units of the call.
5. **`install()` never calls `verify()`.** systemd also reports a program that is not there yet, and an installer can write the unit first. The caller decides if and when it calls `verify()`.

## Considered Options

- **`--recursive-errors=no`, to drop the lines about dependencies.** It also drops problems of the caller's own file. With `After=network`, which systemd ignores, and with `Requires=absent.service`, the program printed no line about the file and ended with 0. That is a wrong `[]`. The flag makes systemd skip the dependencies of each unit (`MANAGER_TEST_RUN_IGNORE_DEPENDENCIES`).
- **Only the files of the call, in `SYSTEMD_UNIT_PATH` or below `--root=`.** A good unit gets false problems. "Unit real.service not found" came on 263, and "Unit sysinit.target not found" on 259. With `--root=`, "Command /bin/true is not executable" came too, because systemd looks for programs below that root.
- **The first form, repaired.** It needs one more copy of systemd's rules for names, and it still acts on sentences that a value can imitate.
- **The journal as the log target.** The journal gets `CONFIG_FILE=` and `CONFIG_LINE=` as data. But the path of its socket is fixed in the source, so the values of the caller would go to the journal of the machine.
- **`SYSTEMD_LOG_LOCATION=1`, to find an imitated line.** The imitated line has the same source location as the real message that quotes it.
- **Run `verify` twice, with and without the files, and subtract.** A new unit has no "before", and a dependency that only the new unit loads looks new. A host can still do this for a drop-in.
- **Drop-ins of the package that set `LogLevelMax=` back to `debug`.** They come too late. systemd logs while it reads the files, with the level that it has read so far. With such a drop-in, "Dependency After=a.service is dropped." stayed hidden on 263 and 259.

## Consequences

- A list with lines in it does not mean that the caller's files are wrong. A host that judges only its own files takes `'file'`, and `'unit'` with a name that it knows. It must look at `'nothing'` too, because the refusal "Unit a.service has a bad unit file setting." is there.
- `verify()` is a lint of the caller's own files. It is not a security gate: a value can make a line with a wrong label. No line is lost for it, and no such line makes the call reject. A host shows the messages as text and does not act on their words.
- **A low `LogLevelMax=` hides problems.** When the files of a unit, or a drop-in of the machine for it, set `LogLevelMax=` below `warning`, systemd hides the messages of that unit from `verify()`, as it hides them from the journal. The answer can then be `[]`. To see the messages, verify the unit without that key.
- A unit that is nowhere, or that has a mask, is a line in the list and not an error class. Only a sentence says it, and a value can imitate that sentence.
- `verify()` runs no generator, so a unit that a generator makes is "not found".
- When systemd refuses a unit, `verify()` gives the lines and does not look for unread files. An unread file shows in the next call.
- The form of the dump is no promise of systemd. If a later version changes it, `verify()` rejects until the package follows.

## Confirmation

**Tests.** They are in [`src/systemd-analyze.test.ts`](../../src/systemd-analyze.test.ts), and each runs on systemd 263 and 259:

- The labels: "verify() gives the file and the line of what systemd ignores, also in a drop-in, once, and [] for good files, whatever the umask", "verify() gives a line about a unit under its name, of a template too, and one that names nothing, also with exit code 0" and "verify() gives also each line about a file and a unit of the machine, under a label of its own, and removes its folder".
- The aliases that broke the first form: "verify() gives what systemd says about a unit of the machine with a drop-in under its real name, also through a chain of aliases".
- A unit that does not load: "verify() gives a line for a unit that systemd does not load: one that is nowhere, a loop of links, a link to nothing, a mask and a scope".
- The imitated lines: "verify() keeps each line that a value of a file makes, and no such line makes it reject" and "verify() takes no value of a file for a line of the dump: a path in it is not read, the start of a dump is no unit, and a whole dump makes it reject".
- No wrong `[]`: "verify() rejects, and never gives [], when systemd-analyze comes to no unit, fails with no line or prints another dump, and takes no log variable from env".
- The unread files: "verify() rejects for a file of a unit that systemd does not read, because its instance has a file of its own on the machine or in the call" and "verify() rejects for a drop-in that no unit of the call reads, and the error has its path and no value of a file, and gives the lines of a unit that systemd refuses first".
- The limit: "the limit of verify(): a unit with a low LogLevelMax= hides its own messages, as in the journal, and gives [], and without that key they come".

No test shows that `install()` does not call `verify()`. The code shows it: `src/local-manager.ts` and `src/unit-file-tree.ts` do not use `SystemdAnalyze`. The README says it under "Ask systemd-analyze".

**Mutants.** 32 mutants of `SystemdAnalyze` and its errors ran on both versions. The tests caught 31 at first. The survivor accepted a dump with fewer units than the call, as long as it had one. The test "verify() rejects, and never gives [], …" got a case with two units and one dump, and now catches it. Among the others were:

- each path labelled `'file'`, the `'machine file'` lines left out, and no label `'unit'`;
- the lines about units outside `units` left out, and an error for "Unit X not found.";
- no rejection when systemd comes to no unit, or when it fails with no line;
- a drop-in of the package that sets `LogLevelMax=debug`;
- no look at unread unit files, no test for too few or too many dumps, a search for the path in the whole dump, and a count of each line that looks like the start of a dump.

**Probes.** The two exit codes (the unit with 1 also wanted a broken unit, which alone gives 0), the options of `systemd-analyze` and the imitated lines were probed on 263 (263-1) and 259 (259.9-0ubuntu0.1), one run for each case. Both versions gave the same answer, but for the unit that is "not found" above. The debug level costs no time that we could measure: the mean of 20 runs was 13 ms with it and 16 ms without on 263, and 18 ms and 17 ms on 259.

**The source of systemd**, at the tag v263 (read, not run):

- `src/core/unit.c` lines 3300 to 3301: the flag of `--recursive-errors=no` skips a dependency.
- `src/basic/log.c` line 230: the fixed socket of the journal. Lines 1616 to 1618: the file and the line as data, and the text `file:line: message`. Lines 794 to 806: a message is cut at each newline.
- `src/core/unit.h` line 1144 and `src/core/unit.c` lines 6436 to 6443: `LogLevelMax=` of a unit limits the messages about it. `src/core/unit.c` lines 3294 to 3296 give such a message while systemd adds a dependency of the file.
- `src/analyze/analyze-verify-util.c` lines 262 to 263, and `src/core/unit-serialize.c` lines 595 to 602: at the debug level, `verify` prints each unit with its `Fragment Path:` and each `DropIn Path:`. v259 has the same in lines 255 to 256 and 573 to 580.

**The leading tools.** Six run the program from code, and none sorts its lines inside a library:

- Four use the exit code: [systemd's own test](https://github.com/systemd/systemd/blob/v263/test/units/TEST-81-GENERATORS.run-generator.sh#L41), [git](https://github.com/git/git/blob/5f6b6aa3ab4ab9f68271055da51da6746cba707e/t/t7900-maintenance.sh#L29-L38), the [Amazon EKS AMI](https://github.com/awslabs/amazon-eks-ami/blob/ddc5e2545de1e9ccaa7ac9a214216872d71c47bf/templates/al2023/runtime/bin/setup-local-disks#L106) and [Kubespray](https://github.com/kubernetes-sigs/kubespray/blob/9dd27f7a0a6e7fe0088c072e64a57c9090945bf7/roles/kubernetes/node/tasks/kubelet.yml#L60).
- [pytest-testinfra](https://github.com/pytest-dev/pytest-testinfra/blob/e7a9576b34116637884d77f7f00a51711af7b131/testinfra/modules/service.py#L210-L220) takes any output as a problem, because "a bad unit file still returns a rc of 0".
- [DC/OS](https://github.com/dcos/dcos/blob/a31f214783012f3523576c01d88c6ada15ea5e45/packages/dcos-integration-test/extra/test_units.py#L21-L40) filters in the host: it skips each line without its own `dcos-`, because "third-party software ships bad unit files". That is the split of this ADR.

The whole test target ran on 2026-12-26 on the source of zukhruf 2a5df6b5f, on one Linux machine with 32 cores that other work loaded: 2,280 tests in 46 files, and all passed. The run on all cores took 6 min 46 s (load average 11 at its start and 84 at its end). A second run, with the test processes pinned to four cores (`taskset -c 0-3`), took 16 min 53 s (load average 84 at its start and 32 at its end). The containers of the tests were not pinned and used all cores, so this is not the time of a machine with four cores.
