# systemd

A client for systemd, the service manager of Linux. It writes unit files, installs them, and drives the managers that run the units. Where systemd has a word, the package uses it, and the entry names the manual page and its section, as systemd 260.5 has them. The entries under "The words of this package" are for things that systemd has no word for, or that the package made. An entry there says so when its word comes from another place.

## Language

### The words of systemd: units and their files

**Unit**:
One thing that a manager starts, stops or watches, such as a service or a timer. Its name is a prefix and the suffix of its type, such as `nginx.service` (systemd.unit(5), "Description"). In code, the name is a `UnitName`.
_Avoid_: Service (one unit type), job (a request to a unit), unit file (the text; a transient unit has none that somebody wrote)

**Unit type**:
What the suffix of a unit name says. systemd.unit(5), "Description", has 11: service, socket, device, mount, automount, swap, target, path, timer, slice and scope. In code, `UnitType`.
_Avoid_: Unit kind (a kind is a kind of value), class

**Unit file**:
"A plain text ini-style file that encodes information about" a unit (systemd.unit(5), "Description"). A scope has none. In code, a `UnitFile` is a name, a text and the managers that can read it.
_Avoid_: Unit (what the manager runs), configuration, drop-in (it changes a unit file)

**Key**:
The name before the `=` in a line of a unit file, such as `ExecStart`. The classes of the package take the keys under systemd's own names.
_Avoid_: Setting, directive and option (systemd's pages use all three for the same thing), property (what a manager answers)

**Property**:
A named value that a manager gives for a unit or for itself, as org.freedesktop.systemd1(5) lists them. `show()` reads properties. The name can differ from the key: the property of `JobTimeoutSec=` is `JobTimeoutUSec`.
_Avoid_: Key (what a unit file has), field, attribute

**Template**:
A unit file for many units, with a single `@` at the end of its prefix, such as `worker@.service` (systemd.unit(5), "Description"). A template is a file and no unit: nothing can start it. In code, `TemplateName`.
_Avoid_: Generic unit, pattern

**Instance**:
A unit that systemd makes from a template, such as `worker@a.service`. The instance name, `a`, stands between the `@` and the suffix (systemd.unit(5), "Description"). `instanceName()` gives the full name.
_Avoid_: Copy, replica, process (a unit can have none, or many)

**Specifier**:
A `%` and a letter that systemd replaces when it loads the file, such as `%h` for the home folder (systemd.unit(5), "Specifiers").
_Avoid_: Variable (`$NAME` in a command), placeholder

**Drop-in**:
A file `<unit>.d/<name>.conf` that systemd reads after the unit file, "to alter or add configuration settings for a unit, without having to modify unit files" (systemd.unit(5), "Description"). In code, `DropInFile` makes the text, and a `DropInId` is the `unit` and the `name`.
_Avoid_: Override, patch, snippet

**Name prefix**:
The start of a unit name that ends in `-`, as in `foo-.service`. A drop-in for it applies to each service whose name starts with `foo-`.
_Avoid_: Wildcard, pattern (`UnitFilter` has patterns), command prefix (the `-`, `+` or `@` before a command)

**Alias**:
A second name of a unit: a symlink from the new name to the existing one, which `Alias=` in the `[Install]` section makes when the unit is enabled (systemd.unit(5), "Description").
_Avoid_: Symlink (each one, whatever it is for), linked unit file, copy

**Mask**:
What makes a unit impossible to start: its unit file "is empty (i.e. has the file size 0) or is symlinked to /dev/null" (systemd.unit(5), "Description"). `UnitFiles.mask()` makes the symlink. An install does not write over a mask, and rejects with `UnitMaskedError`.
_Avoid_: Disabled (a disabled unit can still start), blocked

**Symlink, linked unit file**:
Two things. A symlink is a kind of file: a path that points at another one. A linked unit file is a unit file outside of the folders that systemd reads, with a symlink to it in one of them, as `systemctl link` makes it (systemctl(1), `link`). `UnitFiles.link()` makes one. An install that finds a symlink at the path of its file, whoever made it, rejects with `UnitLinkedError`, unless the symlink is a mask.
_Avoid_: Link (it can mean either), hard link, alias and mask (two other uses of a symlink)

**Enabled, disabled**:
Whether the symlinks that the `[Install]` section of a unit file asks for are there (systemctl(1), `enable`). An enabled unit need not run.
_Avoid_: Started, active, installed (the file is in the folder), on and off

**Vendor**:
Whoever ships unit files with the system, in a folder such as `/usr/lib/systemd/system`. systemd.unit(5) has the word in its example "Overriding vendor settings". An `uninstall()` gives a unit of the vendor back when a file of the package replaced it.
_Avoid_: Distribution, upstream, default

**Preset**:
The policy that says which units are enabled by default (systemd.preset(5), "Description"). `UnitFiles.preset()` applies it, and so does an `uninstall()` for a unit of the vendor.
_Avoid_: Default, profile

**Generator**:
A small program that systemd runs at boot and at each reload of the manager, before it loads unit files. It turns configuration that is not native to systemd, such as `/etc/fstab`, into units (systemd.generator(7), "Description").
_Avoid_: The directives script (`scripts/directives.ts`, which writes `src/directives.generated.ts`)

**Condition, assert**:
A key `Condition…=` or `Assert…=` of `[Unit]`. systemd looks at each before it starts the unit. When a condition does not hold, it skips the start, and when an assert does not hold, it stops the start with an error (systemd.unit(5), "Conditions and Asserts"). `SystemdAnalyze.conditions()` asks about both.
_Avoid_: Check (what the package does with a value, or a row of `security()`)

### The words of systemd: managers and what they do

**Manager**:
A running systemd that loads units and runs them (systemd(1), "Description"). In code, a `Manager` holds a connection to one, and no state.
_Avoid_: systemd (the software), systemctl (a program that asks a manager), daemon

**System manager**:
The manager of a machine, which runs as its first process (systemd(1), "Description"). A change of it needs root. `['--system']` selects the one of this machine.
_Avoid_: Root manager, init

**User manager**:
The manager of one user, which systemd starts through `user@.service` (systemd(1), "Description"). `['--user']` selects the one of the user of this process.
_Avoid_: Session, user service

**Capsule**:
One more manager under a user ID that systemd allocates, in the system unit `capsule@<name>.service` (capsule@.service(5), "Description"). It reads unit files as a user manager does, but starts `capsule@<name>.target` first, and not `default.target`.
_Avoid_: Container, sandbox, user manager (the manager of a user, who has to be there)

**Runtime scope**:
Whether a program of systemd works for the machine or for a user: `--system`, `--user`, or `--global` for all users. The word is `RuntimeScope` in the source of systemd (`src/basic/runtime-scope.h`). In code, the label or the parameter `runtimeScope`.
_Avoid_: Scope alone (a unit type), runtime alone (in `/run`), manager kind

**Lingering**:
The user manager is there from the boot, and stays after the user logs out (loginctl(1), `enable-linger`). `UserManager.lingering()` reads it.
_Avoid_: Persistent (a key of a timer), background

**Job**:
A request to change the state of a unit, such as a start or a stop, that waits or runs in the queue of a manager (systemd(1), "Units"). `Jobs` lists and cancels jobs. A job can go on after a `signal` ended the wait of a call.
_Avoid_: Service, task, the work of a program, launchd's job (a definition)

**Job mode**:
How a new job deals with the jobs that are in the queue already, such as `replace` or `fail` (systemctl(1), `--job-mode=`). In code, `JobMode`.
_Avoid_: Strategy, policy

**Reload of the manager**:
The manager reads all unit files again: `systemctl daemon-reload`, or `Manager.reload()`. No unit restarts.
_Avoid_: Reload of a unit (`ExecReload=`: the program reads its own configuration), restart, re-execution (`daemon-reexec`)

**Transient unit**:
A unit that a program asks a manager for while it runs, with no file that somebody installed (systemd-run(1), "Description"). The manager keeps it in a file that it writes itself, and forgets the unit when it ends, unless it failed. In code, `SystemdRun`, `SystemdMount` and `Busctl.scope()` make them.
_Avoid_: Temporary unit, runtime unit (a unit file in `/run`)

**Scope**:
A unit for processes that another program started: scope units "manage externally created processes, and do not fork off processes on their own" (systemd.scope(5), "Description"). It ends with its last process.
_Avoid_: Service (its manager starts the processes), the choice between `--user` and `--system` (the runtime scope)

**Slice**:
A unit that holds other units and limits their resources as a group. The name gives the parent: `a-b.slice` is in `a.slice` (systemd.slice(5), "Description").
_Avoid_: Group, control group (what the kernel has)

**Target**:
A unit that groups other units and is a point to order them by, such as `timers.target` (systemd.target(5), "Description").
_Avoid_: What selects a tree (`TreeTarget`, the `target` of a `UnitFileTree`), what `UnitFiles` works on (a place), where a manager or a service logs to (a log target)

**Trigger**:
A unit that starts another one: a timer, a path, a socket or an automount. `Triggers=` and `TriggeredBy=` are the two sides of the relation (systemd.unit(5), "Mapping of Unit Properties to Their Inverses"). In code, `TransientTrigger` is the timer, path or socket that `SystemdRun.trigger()` makes to start a service.
_Avoid_: A key of a timer, such as `OnCalendar` (an `On…` key), event, hook, schedule

**Main process, control process**:
The main process of a unit "is the one that defines the life-time of it". A control process "is one that is invoked by the manager to induce state changes of it", such as the program of `ExecStop` (systemctl(1), `--kill-whom=`). Only a service has a main process.
_Avoid_: Child, worker

### The words of this package: files

**Unit file class**:
A class that makes the text of a unit file from its keys: `ServiceFile`, `TimerFile` and one for each other unit type but the scope. It needs no systemd, and the same keys give the same text.
_Avoid_: Handle (`Service` drives the unit), builder

**Definition**:
The object that the constructor of a unit file class takes: a name, a `manager`, and the keys by section. In code, `ServiceDefinition` and its kind.
_Avoid_: Unit file (the text that comes out), what a manager loaded for a unit, configuration

**Manager kind**:
Which managers obey a file: `'any'`, or `'system'` for one with a key that works only in the system manager. In code, `ManagerKind`, the `manager` of a file. A `UserManager` takes only files with `'any'`.
_Avoid_: Connection (which manager a call asks), runtime scope, kind alone (of a value)

**Folder**:
A folder of unit files on this machine that a program may write: `folder()` gives its path, and `UnitFolder` has the calls. systemd's pages say directory, and so do the names of our internal classes `UnitDirectory` and `WrittenDirectory`.
_Avoid_: Directory (but in a key, such as `RuntimeDirectory`), unit path (all the folders that a manager reads, its `UnitPath`)

**Runtime**:
In `/run`, so gone after a reboot. The option `runtime: true` selects the folder and the symlinks there, as `--runtime` of systemctl(1) does.
_Avoid_: Temporary, transient (a unit that a manager made)

**Install**:
Make the files of one folder, and the units that they define, match the files of a call, and change only what differs. `install()` of a local manager also starts and enables. `install()` of a tree only writes and enables.
_Avoid_: Enable (one part of it), the `[Install]` section (what `enable` reads), deploy

**Shadowed**:
A file has no effect, because systemd reads another file of the same name in a folder that comes first. systemd says nothing about it. An install rejects with `UnitShadowedError` or `DropInShadowedError`, and `by` is the path of the other one.
_Avoid_: Masked, overridden, replaced

**Tree**:
A folder that is, or will be, the root of a system that does not run, or the unit files for each user of this machine. The package asks no manager about it. In code, `UnitFileTree`, and its `TreeTarget` selects it. A symlink in a tree starts at the root of the tree.
_Avoid_: Disk image (one file), image, chroot (a program runs in it), root (the top folder of the tree)

**Written folder, read folder**:
The two uses of the folders where `systemctl --root=` looks for units. systemctl changes files in a written folder, such as `etc/systemd/system`, and only reads a read folder, such as `usr/lib/systemd/system`. In code, the `use` in `SEARCHED`. The rule for symlinks is stricter for a written folder.
_Avoid_: Writable (what the permissions say), source and target

**Disk image**:
One file with a file system or a GPT partition table, which `systemctl --image=` opens. In code, `DiskImage`. It has no folder on this machine, so only `UnitFiles` works on it.
_Avoid_: Tree (a folder), `Image` (what a service mounts, as in `MountImages`)

### The words of this package: values

**Literal**:
A string reaches systemd as it is: systemd reads the same characters back, with each `%`, `$`, quote and `\`. Each plain string of a definition is literal.
_Avoid_: Raw, escaped (what the renderer writes to keep it literal)

**`specified`**:
The template tag for a text with specifiers. Its words are systemd's, and each `${value}` in it is literal. The result is a `Specified`.
_Avoid_: String (a plain string is literal), template (a unit file)

**Check rule**:
The rule for what the package checks of a value. It has three cases:

- The type refuses what a type can say. The wrong value does not compile.
- What systemd reports when it loads the unit is written, and not checked. `SystemdAnalyze.verify()` gives the words of systemd.
- A loss is a `RangeError`, and so is a value that fails only the start, with an error that names no key.

_Avoid_: Validation (the package has no second copy of systemd's parsers), a key of `[Unit]` (a condition), a row of `security()` (a `SecurityCheck`)

**Loss**:
systemd drops a value, changes it or reads it as another key, and gives no message. In code, a `Loss` in `src/render.ts` finds one in a value, and `LOST_KINDS` in `src/assignment.ts` has the values that a reload of the manager changes for a transient unit.
_Avoid_: Refusal (systemd does not load the unit, and says so), warning

**Kind**:
How systemd reads the value of a key, and so its type and how it is written. Most kinds have the name of the function of systemd that reads the value, without `config_parse_`. `scripts/kinds.ts` has a row for each, and `Kind` in `src/directives.generated.ts` has the names.
_Avoid_: Unit type, manager kind, the `kind` of a `Machine` (the host or a container), type (the TypeScript type is one part of a kind)

**Reset**:
`{ reset: true }` for a key in a drop-in or in `setProperties()`: it takes away what the files before it say, with the empty value of the key. A `then` gives the new value. Not each key has one, because systemd cannot reset each.
_Avoid_: `resetFailed()` (it clears a failure), clear, delete

**Family**:
Keys that systemd keeps in one place, so that an empty value of one takes all of them away. One key of the package resets the family, and its members have no `reset`. In code, `Families` has 14. The names of seven come from systemd or from its source. The other seven are ours, because systemd has no word for them: `IOSchedulingClassAndPriority`, `CPUSchedulingPolicyAndPriority`, and `RuntimeDirectoryAndMode` with the same for `State`, `Cache`, `Logs` and `Configuration`. `FAMILY_RESETS` has two more, `Listen` and `StandardInput`: each is a key that holds the values of its family too.
_Avoid_: Section, group, kind (keys of one kind need not share a place), a base class of errors (a family of `@zukhruf/errors`)

### The words of this package: calls

**Connection**:
Which manager a program of systemd asks, as the options that select it, such as `['--user']`. In code, `Connection`. It opens nothing: each call starts a program.
_Avoid_: Session, socket, scope (a unit type)

**Transport**:
The part of a connection that leads to a manager other than the own one: `--host=`, `--machine=` or `--capsule=`. The word and its members are those of `BusTransport` in the source of systemd (`src/shared/bus-util.h`). A connection of `--user` or `--system` alone has none, where systemd says `local`.
_Avoid_: Protocol, remote (`--machine=` and `--capsule=` can be on this machine)

**Local manager**:
A manager of this machine with the folder of its unit files, so it can install: `UserManager` or `SystemManager`. In code, `LocalManager`.
_Avoid_: `LocalConnection` (each manager that systemctl reaches with no ssh)

**Handle**:
An object for one unit of one manager, such as `Service` or `Timer`. It holds a manager and a name, and no state: each call asks systemd. It exists also when the unit does not. In code, each handle is a `UnitView`, and `Unit` is the one for a type that the caller does not know.
_Avoid_: Unit file class (`ServiceFile` makes a text), unit (what the manager has)

**Place**:
What `UnitFiles` works on: a `Manager`, a `UnitFileTree` or a `DiskImage`. Each has the `systemctl()` of the interface `Systemctl`.
_Avoid_: Target (a unit type), location, the place of a file (the path where an install puts it, or where a mask or a symlink is), `/run` and `/etc` (the two folders of an install)

**Tie**:
How the unit of a `SystemdRun.command()` is bound to the command that the caller starts: `'wait'`, `'pipes'`, `'terminal'` or `'scope'`. In code, `RunTies`.
_Avoid_: Mode (a job mode), attachment

**Problem**:
One line that systemd prints when `SystemdAnalyze.verify()` loads units. `about` says what the line itself names: a file of the call, a file of the machine, a unit or nothing. It does not say that a file of the call is wrong.
_Avoid_: Error (`verify()` resolves with problems), failure

### The words of this package: an install that ends early

**Unfinished list**:
The units that a call of a local manager began to change, until the call finished. The next install restarts each one that it gets, whatever systemd says about it, or stops one that lost its `[Install]` section. It is the file `unfinished` beside the lock.
_Avoid_: Queue (the jobs of a manager), log, start list

**Stop list**:
The services of each socket that the call will restart, as they were before the call wrote its new files, each with the socket as its cause. Such a socket can also be one whose file is the same, and that is down while its service runs. After the write of a changed file, nothing else names its old services. It is the file `stop-list`.
_Avoid_: Unfinished list, start list

**Start list**:
The units that ran and that a stop of the call took down, each with the unit of the call that is its cause. The service of a socket that restarts is on the list only when it ran and starts again for a unit of the call with `Requisite=`. The next install that finishes the cause starts them again. It is the file `start-list`.
_Avoid_: Unfinished list, the units that a call enables

**Unit of the caller**:
The unit that the process runs in that called `install()` or `uninstall()`, as `systemctl whoami` says. When the call would stop or restart it, or would wait for its job, the call rejects with `CallerUnitError`. `found` says how far the call was:

- `before the write`: nothing changed.
- `after the reload`: the new files are written, and nothing stopped or started.
- `in the queue`: a job of the call waits for a job of the unit of the caller, and stays in the queue.

_Avoid_: Main process, own unit

### The words of this package: evidence

**Trial**:
The real operation, done to learn whether it works. The package tries first and asks after a failure. It checks first only where the trial is not safe, such as systemctl changing the files of this machine in place of those of a tree.
_Avoid_: Dry run, check (it comes before the act)

**Probe**:
A command that ran on a real systemd to see what it does, outside of the tests (#10186).
_Avoid_: Test (it is in `src/`, and runs again), trial

**Read, not run**:
A statement that comes only from source code: that of systemd, where the sentence names the function or the file, or that of this package.
_Avoid_: Probed, proved

**Not proved**:
No test and no probe showed the statement, so nobody may build on it.
_Avoid_: False, unsupported, read, not run
