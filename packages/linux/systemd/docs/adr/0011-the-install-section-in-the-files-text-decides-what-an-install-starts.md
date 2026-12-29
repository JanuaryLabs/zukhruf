# The `[Install]` section in the file's text decides what an install starts

Tests changed on 2026-12-29 (#11961): of the tests that this document names, these stay: "install() writes a service and its timer, starts and enables the timer only, and a second install changes nothing", "install() of a changed file stops the old unit, moves its links, and leaves a unit with no [Install] section running", "install() leaves a unit that refuses a stop running, and uninstall() ends it", "install() of a changed slice keeps the services in it, and of a changed socket stops its running service first", "install() of a template moves the links of its enabled instances, and uninstall() ends each instance", "install() of a file with no [Install] over a unit of a vendor that has one stops that unit and removes its link" in `src/local-manager.test.ts`. The others are deleted.

Status: Accepted 2026-12-25 (backlog #10186).

Decision-makers: Ezz, on one split; the session of #10186, on how an install reads the section. The session asked "Does install() also enable and start the units that have an [Install] section?", and Ezz picked the option "Yes". The other option was "No, only write".

An install gets the files of units that belong together, such as a timer and its service. The timer starts the service at its time. So an install must start the timer, and must not start the service: that would run the job at the time of the install.

An install must therefore know which units it starts. systemd has a sign for this in the unit file. The `[Install]` section says which symlinks `systemctl enable` makes for the unit. systemd.unit(5), "[Install] Section Options", says that the section "is not interpreted by systemd(1) during runtime". The timer has the section. The service that the timer starts needs none.

The answer of the manager is not the same sign. Its property `UnitFileState` tells which symlinks are there, and somebody can make a symlink for a unit that has no section.

## Decision

An install enables and starts a unit whose unit file has an `[Install]` section. It only writes the file of a unit that has none, because another unit starts that one.

- **The text of the file says whether the section is there.** An install reads the new text from the call. It reads the old text from the folder. When the folder has no file of that name, it reads the file that the manager loaded, such as one of a vendor.
- **The package reads the header as systemd does.** `hasInstallSection()` in `src/unit-directory.ts` follows `config_parse()` of systemd:
  - The ends of a line are a newline, a carriage return, or the two side by side in either order, each also with one NUL after it, and a NUL alone.
  - The first byte order mark at the start of a line that is no comment is no part of that line, on whatever line it is. A `#` after it makes no comment.
  - A line is a comment when its first character after the leading spaces and tabs is `#` or `;`.
  - An odd number of `\` at the end of a line joins the next line that is no comment.
  - The header is `[Install]` alone on its line. Only spaces and tabs can be around it.
- **The old and the new text together say what happens to a unit that is there:**

  | Old text        | New text | What an install does                                                                                |
  | --------------- | -------- | --------------------------------------------------------------------------------------------------- |
  | with or without | with     | Enables the unit, and starts it or restarts it when that is necessary                               |
  | with            | without  | Stops the unit, unless it refuses a stop, and takes its symlinks away                               |
  | without         | without  | Writes the file. The unit goes on, and each command after the one that runs comes from the new file |

  The last row says what the install does for the unit itself. A running unit of that row can still stop or restart:
  - The install stops a unit that is on the unfinished list, unless it refuses a stop.
  - The install stops the running service of a socket with `Accept=no` that it restarts, unless the service refuses a stop. [ADR 0010](./0010-install-is-a-reconcile-with-a-lock-and-a-list-of-unfinished-units-that-reloads-restarts-once-and-enables-last.md) says which file of the socket counts.
  - systemd restarts a unit that has `Requires=`, `BindsTo=`, `PartOf=` or `Requisite=` for a unit that the install restarts. When the install stops that other unit, systemd stops this one too, and ADR 0010 says what starts again.
  - systemd stops a unit that a stopped or restarted unit names in `PropagatesStopTo=`, one that has a `Conflicts=` with a unit that starts, and one with `StopWhenUnneeded=yes` when the last unit that needs it stops. [ADR 0012](./0012-a-call-from-inside-a-unit-is-refused-when-it-could-stop-that-unit-and-asks-systemds-queue-whether-it-would-wait-for-it.md) follows the first two of these too. It does not follow `StopWhenUnneeded=`: a call from inside such a unit is not refused.

- **Some changed units get no restart.** An active unit whose new file has `RefuseManualStop=yes` goes on running, as a unit with no section does. A slice and a target get a start and no restart: the reload gives a slice its new limits, and the start of a target starts its new `Wants=`.
- **A unit that systemd lets nobody start by hand is only enabled.** Its `CanStart` is `no`, as with `RefuseManualStart=yes`.
- **A template starts nothing.** It is a file and no unit. Its enabled instances get the symlinks of the new section.
- **A section that only a drop-in has does not count.** The caller uses `UnitFiles.enable()` and starts the unit.

[ADR 0010](./0010-install-is-a-reconcile-with-a-lock-and-a-list-of-unfinished-units-that-reloads-restarts-once-and-enables-last.md) decides the order of the steps, and what the next install does after a call that did not finish. It also decides that a socket with an unchanged file, which is down while its service runs, takes the path of a changed socket.

## Considered Options

- **Only write the files.** This was the other option of Ezz's split. The caller then enables and starts each unit.
- **Start each unit of the call.** The service of each timer would run at the install.
- **Ask the manager for `UnitFileState`.** A symlink that `UnitFiles.addWants()` made gives the state `enabled` to a unit with no section. An install would then start or restart a unit that only another unit starts.
- **Read the section from the definition.** Only the unit file classes of the package have a definition. An install takes each `UnitFile`, which is a name, a text and a manager kind, so a text from another source has no definition to read.
- **Search the text for `[Install]`.** The word can be in a comment, or in a line that a `\` joins to the one before it. systemd sees no header there.
- **Read the header in the text by the rules of systemd.** This option was selected.

## Consequences

- One call installs a timer and its service, and the job does not run at the install.
- The rule is the same for each unit type, and for a text that no class of the package made.
- To stop a unit and disable it, install its file without the section. When an active unit requires it, systemd brings it back: the install starts the active unit again.
- A service with no section in the old and in the new file gets no restart of its own. The reload of the install gives it the new file, but the command that runs ends as it began. For a program that runs for a long time, that is a long time on the old command. Each later command comes from the new file, also `ExecStartPost=` and `ExecStopPost=`. An install does not say so. The cases under the table in Decision are the exceptions. One is the service of a socket with `Accept=no` that the install restarts: it stops with its socket, unless it refuses a stop.
- Such a service can lose work in silence. When the new file does not have the command that runs, systemd skips the rest of `ExecStart=`, and the result is still `success`.
- An install does not start a unit because of a symlink that `addWants()` or `addRequires()` made. When the old file has no `[Install]` section, the install does not run `systemctl disable` on the unit, and the symlink stays. An enabled instance of a template and a unit that an `Also=` names are the exceptions below.
- An install can remove such a symlink when the old file has an `[Install]` section. It runs `systemctl disable` on the unit when the text changed, when the unit lost its section, or when the unit is on the unfinished list. It also does so for a socket that takes the path of a changed one because its service runs, and for a unit that is enabled only in `/run` when the install is not a runtime one. This is the behavior of systemd's own `disable`: it "removes all symlinks to matching unit files, including manually created symlinks" from the unit configuration directory (systemctl(1), `disable`). That `disable` works on one folder: the one in `/run` for a runtime install, and the one that stays for any other. A symlink in the other folder stays, such as the one of a unit that is enabled only in `/run` (read in the source of systemd, not run). The `enable` after it makes only the symlinks of the new section. The caller then calls `addWants()` or `addRequires()` again.
- An install with a template removes such a symlink of an instance, whatever the `[Install]` section says, and also when no file changed. It runs `systemctl reenable` on each instance that a symlink in the folder enables and that has no file of its own. `reenable` is a `disable` and then an `enable`. With no section in the template, nothing makes the symlink again.
- `disable` and `reenable` follow `Also=`. So they can also remove such a symlink of the unit that an `Also=` names.
- A drop-in with an `[Install]` section has no effect on what an install starts.
- The package has its own copy of the rule for a header. When systemd changes `config_parse()`, `hasInstallSection()` must follow.
- `UnitFileTree.install()` uses the same function to select the units that it enables. It starts nothing.

## Confirmation

Each test of `src/local-manager.test.ts` below runs as root for the system manager and as a user for the user manager, on systemd 263 and 259.

- "install() writes a service and its timer, starts and enables the timer only, and a second install changes nothing": the timer is `active` and `enabled`, the service is `static`, and its program did not run.
- "install() of a changed file stops the old unit, moves its links, and leaves a unit with no [Install] section running": the unit that lost its section is `inactive` and `static`, and its symlink is gone. The unit that never had one keeps its main process.
- "install() of a changed unit with no [Install] leaves it running and keeps the link that addWants() made": `UnitFileState` is `enabled` before the install. A header that a `\` joins to the line before it, and one in a comment, change nothing. A header with a space, a tab and a carriage return around it counts, and the unit runs from its new file.
- "install() finds the [Install] section behind a byte order mark as systemd does: the first mark of a file goes on whatever line it is, and a "#" after it makes no comment": a second mark before the header hides it, and the unit is `inactive` and `static`.
- "install() leaves a unit that refuses a stop running, and uninstall() ends it": the program of the old file runs after the install of the changed file.
- "install() of a changed slice keeps the services in it, and of a changed socket stops its running service first": the slice has its new weight, and the service in it keeps its main process.
- "install() enables only a unit that nothing can start, and takes one with only Also= as enabled": the unit with `RefuseManualStart=yes` is `inactive` and `enabled`.
- "installDropIns() and uninstallDropIns() start, enable and disable nothing, and the next install() does not start a unit that only a drop-in gave an [Install]": the unit stays `inactive` and `disabled`. After `UnitFiles.enable()` it is `enabled`.
- "install() of a unit that loses its [Install] starts the units outside the call again that require it, and they bring it back": the unit is `active` and `static`, and runs from its new file.
- "install() of a template moves the links of its enabled instances, and uninstall() ends each instance".
- "install() of a template finishes the links of its enabled instances after a call that ended before that, and takes them away with the section": one of the two instances has only a symlink that `addWants()` made. An install whose template has the same bytes as the file in the folder removes that symlink and makes the one of the section. An install of the template with no section removes the symlinks of both.
- "install() of a file with no [Install] over a unit of a vendor that has one stops that unit and removes its link": the folder has no file of that name, so the install reads the section in the file that the manager loaded.
- "install() of a changed target starts its new Wants= and restarts no unit that is a part of it": the unit with `PartOf=` for the target keeps its process.
- "install() of a changed service with no [Install] gives it each command after the one that runs from the new file, and a command that is gone ends the list with success": two oneshot services with more than one `ExecStart=` and an `ExecStopPost=`. The result of both is `success`.

Probed, one run on each of systemd 263 and 259, as root and as a user. No test of the package asserts it: an install of a changed file whose old one has an `[Install]` section removes the symlink that `addWants()` made for the unit, and the one for a unit outside the call that its `Also=` names. `hasOldLinks()` in `src/local-manager.ts` selects the units for `disable`.

Read in the code, not run. No test of the package asserts it: `hasInstallSection()` skips the spaces and tabs before a `#` or a `;`.

Measured on systemd 263 and 259, one run on each: for 156 unit files on each version, `hasInstallSection()` says the same as the symlink that `systemctl enable` makes or does not make. The files have each sequence of one to three characters out of a newline, a carriage return and a NUL, in four places: before the header, after a `\`, after a comment that follows a `\`, and after the header.

The source of systemd:

- `config_parse()` in `src/shared/conf-parser.c` has the rules for a comment, a joined line and a header ([v263, lines 172 to 455](https://github.com/systemd/systemd/blob/v263/src/shared/conf-parser.c#L172-L455), [v259, lines 172 to 452](https://github.com/systemd/systemd/blob/v259/src/shared/conf-parser.c#L172-L452)). `read_line_full()` in `src/basic/fileio.c` has the ends of a line ([v263, line 1506](https://github.com/systemd/systemd/blob/v263/src/basic/fileio.c#L1506), [v259, line 1460](https://github.com/systemd/systemd/blob/v259/src/basic/fileio.c#L1460)).
- `systemctl enable` reads the section with the same `config_parse()`: `src/shared/install.c` ([v263, line 2226](https://github.com/systemd/systemd/blob/v263/src/shared/install.c#L2226), [v259, line 1455](https://github.com/systemd/systemd/blob/v259/src/shared/install.c#L1455)).
- The same file looks for symlinks first, and looks at the section only when it finds none ([v263, lines 4399 to 4422](https://github.com/systemd/systemd/blob/v263/src/shared/install.c#L4399-L4422), [v259, lines 3158 to 3181](https://github.com/systemd/systemd/blob/v259/src/shared/install.c#L3158-L3181)). So a symlink alone makes a unit `enabled`.
- `unit_file_reenable()` in the same file is a `disable` and then an `enable` ([v263, lines 4234 to 4269](https://github.com/systemd/systemd/blob/v263/src/shared/install.c#L4234-L4269), [v259, lines 2998 to 3032](https://github.com/systemd/systemd/blob/v259/src/shared/install.c#L2998-L3032)). `config_parse_also()` there adds the units of `Also=` to the units of the call ([v263, line 2043](https://github.com/systemd/systemd/blob/v263/src/shared/install.c#L2043), [v259, line 1272](https://github.com/systemd/systemd/blob/v259/src/shared/install.c#L1272)).
- After a reload, `service_deserialize_exec_command()` in `src/core/service.c` looks for the command that runs in the new file. When it is not there and was not the last one of its list, systemd says "Current command vanished from the unit file, execution of the command list won't be resumed." For the last one, it says only "Current command vanished from the unit file.", at the level debug ([v263, lines 4050 to 4162](https://github.com/systemd/systemd/blob/v263/src/core/service.c#L4050-L4162), [v259, lines 3400 to 3512](https://github.com/systemd/systemd/blob/v259/src/core/service.c#L3400-L3512)). With no such command, `service_sigchld_event()` starts no next one, and the result is the one of the commands that ran ([v263, lines 4872 to 4886](https://github.com/systemd/systemd/blob/v263/src/core/service.c#L4872-L4886), [v259, lines 4175 to 4189](https://github.com/systemd/systemd/blob/v259/src/core/service.c#L4175-L4189)).

The whole test target ran on 2026-12-26 on the source of zukhruf 2a5df6b5f, on one Linux machine with 32 cores that other work loaded: 2,280 tests in 46 files, and all passed. The run on all cores took 6 min 46 s (load average 11 at its start and 84 at its end). A second run, with the test processes pinned to four cores (`taskset -c 0-3`), took 16 min 53 s (load average 84 at its start and 32 at its end). The containers of the tests were not pinned and used all cores, so this is not the time of a machine with four cores.
