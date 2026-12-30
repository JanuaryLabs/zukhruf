# @zukhruf/systemd

Write the unit files of systemd, the service manager of Linux, install them, and drive the managers that run them.

The package has a class for the file of each unit type of systemd.unit(5), and a handle that starts, stops and reads a unit of each type. It changes units of somebody else with drop-ins, writes unit files into a machine that does not run, starts units that have no file, and asks `systemd-analyze` about a unit or a value. It runs the programs of systemd (`systemctl`, `systemd-analyze`, `systemd-run`, `systemd-mount`, `busctl` and `loginctl`), and gives each failure that a caller handles in its own way a class of its own.

## Use it

```sh
npm install @zukhruf/systemd
```

```ts
import { Manager } from '@zukhruf/systemd';

const manager = new Manager(['--user'], {
  env: process.env,
  clock: globalThis,
});
const { Version } = await manager.show(['Version']);
console.log(Version); // 263-1
```

The names are the properties of the manager in org.freedesktop.systemd1(5) of systemd 263. An older systemd does not print a newer name, and the call then rejects.

- **Node.js 26.9 or newer.** `pathUnitName` uses the SipHash of `node:crypto`, which older versions do not have.
- **systemd 263 and 259.** The tests run on 263, in Debian, and on 259, in Ubuntu 26.04, where 259 does something in another way. `unitByPid()` needs systemd 254, because `systemctl whoami` came with it (systemctl(1)). Where a call needs a newer one, this page says so.
- A statement on this page about systemd comes from a test in `src/`, from a test or a probe that ran on 263 and 259 and is not kept (backlog #10186), or from the manual page that it names. A few come only from source code, that of systemd or of this package: the sentence then says "read, not run", and for systemd it names the function or the file. "Not proved" means that no test and no probe showed the statement, so do not build on it. What a container cannot show, such as a mount, ran once in a virtual machine with systemd 261.3, and the page says so there.

## Choose the manager

The first argument is the options of systemctl(1) that select a manager. `--user` or `--system` is the runtime scope, and `--host=`, `--machine=` or `--capsule=` is the transport.

| Connection                                    | The manager                                                                              |
| --------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `['--user']`                                  | Of the user of this process                                                              |
| `['--system']`                                | Of the machine. A change needs root                                                      |
| `['--user', '--machine=<user>@.host']`        | Of another user of this machine. With root, this also starts a manager that is not there |
| `['--system', '--machine=<name>']`            | Of a container on this machine                                                           |
| `['--system', '--host=<user>@<host>:<port>']` | Of another machine, over ssh                                                             |
| `['--capsule=<name>']`                        | Of a capsule                                                                             |

- `--user` with `--host=` does not compile. systemctl refuses it: "Cannot access user instance remotely."
- `--host=` runs the `ssh` of the `PATH`, with the configuration and the keys of the user. When ssh fails, the error is a `ManagerUnavailableError`, and its `stderr` begins with the line of ssh. `cat()` and the ties `'pipes'`, `'terminal'` and `'scope'` of [`SystemdRun`](#run-a-program-as-a-unit-with-no-file) do not work over it, so they do not compile.
- A capsule needs four things: root, a started `capsule@<name>.service` in the system manager, a folder for its unit files that belongs to the user of the capsule, and a mount namespace for that service. A container that allows none, as Docker makes it, needs a drop-in for the service with `DynamicUser=no`, and a user `c-<name>` with a regular uid. A unit that starts with the capsule has `WantedBy=capsule@<name>.target`, and not `default.target`.
- [`src/connection.test.ts`](./src/connection.test.ts) runs `--host=` over a real ssh to the same machine, `--machine=` for another user, and `--capsule=` with a capsule that runs. `--machine=` with the name of a booted container is not proved.

The constructor runs nothing. Each call starts a program of systemd, which it finds on the `PATH` of `env`. The process gets only `PATH`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS` and `SSH_AUTH_SOCK` of `env`, and `LC_ALL=C`. `systemctl` can also get `SYSTEMD_IN_CHROOT=0` and `SYSTEMCTL_SKIP_SYSV=1`, as [the next section](#work-in-a-chroot-or-without-a-booted-systemd) says, and `systemd-analyze` gets [six more variables](#ask-systemd-analyze) of `env`. It asks nobody for a password.

**The package sets no time limit.** Where polkit did not answer, each call to the system manager took 25 seconds, the limit of D-Bus. Give a `signal` to end a call earlier. It ends the wait, and not the work of systemd.

`UserManager` and `SystemManager` are managers that also [install unit files](#install-unit-files).

## Work in a chroot, or without a booted systemd

In a chroot, `systemctl` alone does nothing for a verb that asks a manager: it writes "Running in chroot, ignoring command" and exits with 0. On a machine that systemd did not boot, such as an app container, it does each verb on unit files on the files of this machine, also with `--host=`. The package lets neither happen:

| Call                                          | `['--user']` or `['--system']`                                                                            | `--host=`, `--machine=` or `--capsule=`                                                                                                                                                                        |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A verb that asks a manager, such as `start()` | Asks the manager, with `SYSTEMD_IN_CHROOT=0`. A chroot with no way to one gives `ManagerUnavailableError` | The same                                                                                                                                                                                                       |
| A verb on unit files: each of `UnitFiles`     | Changes the files of the chroot, and needs no manager                                                     | Asks the other manager, with `SYSTEMD_IN_CHROOT=0` and `SYSTEMCTL_SKIP_SYSV=1`. Where this process does not reach the folder `/run/systemd/system/`, it rejects with `ClientSideInstallError`, and nothing ran |

- `Manager.state()` is `offline` in a chroot with no way to a manager.
- `/run/systemd/system/` is the folder that `sd_booted()` of systemd looks for, to say whether systemd booted the machine. An app container does not have the folder. Neither does a chroot that nobody gave one, also on a machine that systemd booted.
- `SYSTEMCTL_SKIP_SYSV=1` is for systemd 259: for a service that has an init script in the `/etc/init.d` of this machine, its `enable`, `disable` and `is-enabled` run `systemd-sysv-install` here, also over `--host=` or `--machine=`. With `['--system']` alone, 259 still does that, and so changes `/etc/rc*.d`.
- To put units into a system that does not run, such as one that you build in a chroot, use [`UnitFileTree`](#write-unit-files-into-a-machine-that-does-not-run). It needs no manager. In a chroot with no way to a manager, an `install()` of `SystemManager` rejects with `ManagerUnavailableError`. It writes no unit file, and leaves only its [lock](#two-calls-on-one-manager) below `/run`.

## Write a value of a unit file

The package exports the types of the values that a unit file has, and `specified`. Each unit file class takes them.

**The package checks only what systemd does not tell you.** This is the check rule, and it holds for each value on this page:

1. A type refuses what a type can say. The wrong value does not compile.
2. What systemd reports itself when it loads a unit, the package does not check. Such a value is written: the path of a program with a quote, the wrong name of a user, a number that is out of range. `SystemdAnalyze.verify()` gives you the words of systemd, and an install rejects with `UnitRefusedError` for a unit that systemd refuses.
3. A `RangeError` is for a value that systemd loses, changes or reads as another key with no message, or that fails only the start with an error that names no key. It is enough when 263 or 259 does so. The message names the key, and not the value, because a value can be a secret.

A key that a section does not have does not compile. When a variable of a wider type brings one along, it is a `RangeError` that names the section and the key, such as "[Unit] has no key MemoryMax". A name that is no section is a `RangeError` too, such as "systemd has no section [Bogus]". So are a name that begins with `X-`, which systemd ignores by design (systemd.unit(5)), and `[Target]` and `[Device]`, which are unit types with no section of their own.

A string is literal. The renderer writes it so that systemd reads the same string back, with each `%`, `$`, quote, `\` and space in it. What systemd should replace is a value of its own kind:

```ts
import { specified } from '@zukhruf/systemd';

const log = specified`%h/${'100%'}/run.log`; // %h/100%%/run.log
```

The words of the template are systemd's, so `%h` is the home folder, and each `${value}` is literal. A `%` at the end of a word of the template is a `RangeError`, because it would make a specifier with the value after it: write `%%` for a `%`. For a letter that systemd.unit(5) does not have, systemd says that it ignores the text. `specified` does not compile for a key where systemd replaces nothing.

A command has more kinds of word:

| In a command                            | What systemd makes of it                                                                                                           |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `{ variable: 'NAME' }`                  | The value of the variable, as one argument: `${NAME}`                                                                              |
| `{ variables: 'NAME' }`                 | The value, split at its spaces into none or more arguments: `$NAME`                                                                |
| `{ command: […], ignoreFailure: true }` | The same words. A failure counts as success: the prefix `-`                                                                        |
| `{ command: […], privileges: 'full' }`  | The same words, with no restriction of the unit: `+`. `'keep-user'` is `!`                                                         |
| `{ command: […], argv0: 'name' }`       | `name` as its own name: `@`                                                                                                        |
| `{ shell: 'plain', script: '…' }`       | The shell of `User` runs the script, so its quotes and its `$` are those of the shell: the prefix `\|`. `'login'` is a login shell |

These values are a `RangeError`:

| Value                                                                                                                                                                                                                                                                                              | What systemd does with it                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A program that begins with one of `-@:\|+!;`                                                                                                                                                                                                                                                       | It reads a prefix of the command, or its end                                                                                                                                                                                                                                                                                                                                                                        |
| The name of a variable in a command that is empty, begins with a digit, or has more than ASCII letters, digits and `_`                                                                                                                                                                             | `${A}B}` is the variable `A`, and then a text. For the other wrong names that probes ran on 263 and on 259 (`${1A}`, `$1A`, `${}`, `$`, `${A=B}`, `${A B}`, `${É}`, `$A-B` and `${A-B}`), the service starts, and the journal says "Invalid environment variable name evaluates to an empty string: " and the name. The program got an empty word for `${1A}`, `${}`, `${A B}` and `${A-B}`, and no word for `$A-B` |
| A noncharacter such as U+FFFE in a word of a command                                                                                                                                                                                                                                               | The program gets it, and `systemctl show` gives nothing for the unit                                                                                                                                                                                                                                                                                                                                                |
| A text with no quotes around it, such as `Description`, that is empty, ends in an odd number of `\`, or has a space or a tab at an end                                                                                                                                                             | It reads "not set", or joins the next line, or cuts the space                                                                                                                                                                                                                                                                                                                                                       |
| A newline or a carriage return in a value that the text below the table does not name, such as `Description`, `After`, `BindPaths` or `ReadWritePaths`                                                                                                                                             | It ends the line there                                                                                                                                                                                                                                                                                                                                                                                              |
| A NUL in each text but a value of `SetCredential`: also in a command, `Environment`, `LogExtraFields`, `OpenFile` and `StandardInputText`                                                                                                                                                          | It ends the line there. What it does with an escaped one is not proved                                                                                                                                                                                                                                                                                                                                              |
| Half of a surrogate pair                                                                                                                                                                                                                                                                           | Node.js writes another character                                                                                                                                                                                                                                                                                                                                                                                    |
| A `=` in a name of `Environment`, `LogExtraFields` or an attribute                                                                                                                                                                                                                                 | The name ends there: `A=B` with the value `c` sets `A` to `B=c`                                                                                                                                                                                                                                                                                                                                                     |
| A newline or a carriage return in a value of `LogExtraFields`                                                                                                                                                                                                                                      | It reads the text after it as another key of the service, such as its `UMask`                                                                                                                                                                                                                                                                                                                                       |
| `%I`, `%J`, `%P` or `%f` in one of the 15 keys that the text below the table names                                                                                                                                                                                                                 | The same                                                                                                                                                                                                                                                                                                                                                                                                            |
| The path of a `LoadCredential` or a `LoadCredentialEncrypted` with a space                                                                                                                                                                                                                         | It takes the file, and the service never starts                                                                                                                                                                                                                                                                                                                                                                     |
| The path of a `LoadCredential` or a `LoadCredentialEncrypted` with a `\`                                                                                                                                                                                                                           | It finds the file only with the `\` doubled, because it unescapes that path twice                                                                                                                                                                                                                                                                                                                                   |
| The name of a credential with a space, a `\` or a `:`                                                                                                                                                                                                                                              | The service never starts, or the name loses the `\`, or ends at the `:`                                                                                                                                                                                                                                                                                                                                             |
| An `ImportCredential` with a space or a `\`                                                                                                                                                                                                                                                        | The name ends at the space, and the `\` is lost                                                                                                                                                                                                                                                                                                                                                                     |
| A `"` in a path of `BindPaths` or `BindReadOnlyPaths`, and in a folder of `StateDirectory` and the keys like it or the symlink of one                                                                                                                                                              | The service does not start; for the folders, on 259 only                                                                                                                                                                                                                                                                                                                                                            |
| A quote in a path of `MountImages`, a quote or a `:` in one of `ExtensionImages`, and an image with no options whose last path ends in a space                                                                                                                                                     | The service does not start, or gets another path                                                                                                                                                                                                                                                                                                                                                                    |
| A `TemporaryFileSystem` with a `\` or a `:` in its path, or with a space or a tab at its end and no options                                                                                                                                                                                        | A `:` begins the options, and the rest is lost                                                                                                                                                                                                                                                                                                                                                                      |
| A space, a `\` or an ASCII control character in the `options` of an image and in `RootImageOptions`                                                                                                                                                                                                | It gives other mount options, or on 259 the service does not start                                                                                                                                                                                                                                                                                                                                                  |
| A quote in the `options` of an image                                                                                                                                                                                                                                                               | It drops a pair of quotes                                                                                                                                                                                                                                                                                                                                                                                           |
| A `:` in the `options` of a partition of an image                                                                                                                                                                                                                                                  | It reads the text after it as the next partition                                                                                                                                                                                                                                                                                                                                                                    |
| An empty text in the `options` of a partition of an image or in `RootImageOptions`, and in the second also an empty part, such as the end of `ro:`                                                                                                                                                 | It ignores the options, or a part of them                                                                                                                                                                                                                                                                                                                                                                           |
| A name with a space, a comma or a quote in a list such as `After`, `WantedBy`, `RestrictFileSystems` or `NFTSet`, but not in the eight lists that the text below the table names                                                                                                                   | It reads two names, or drops the quote                                                                                                                                                                                                                                                                                                                                                                              |
| An empty member of a list. `UnsetEnvironment` takes one, and `OOMRules` one between two others                                                                                                                                                                                                     | It reads nothing                                                                                                                                                                                                                                                                                                                                                                                                    |
| An allowed name, or an allowed pattern of `LogFilterPatterns`, that starts with `~`                                                                                                                                                                                                                | It reads "all but these"                                                                                                                                                                                                                                                                                                                                                                                            |
| A condition or an assert of `[Unit]` that starts with a space; with a `!`, when it has no `not: true`; or with a `\|`, when it has neither `not: true` nor `any: true`                                                                                                                             | It reads a sign there, and skips the space                                                                                                                                                                                                                                                                                                                                                                          |
| `*` as `BindToDevice`                                                                                                                                                                                                                                                                              | It reads "no interface at all"                                                                                                                                                                                                                                                                                                                                                                                      |
| A number of bytes with a fraction, such as `1.5`, and a size with a unit that is above 0 and below one byte, such as `'0.0001K'`                                                                                                                                                                   | It cuts the fraction, and the second is 0. `'2.3G'` is right: it loses less than one byte                                                                                                                                                                                                                                                                                                                           |
| A number with a leading 0 that has another value as octal, such as `010`, in a range of CPUs or nodes, a port, a number after `vsock:`, the length of an address prefix or the group of `ListenNetlink`; and in a percentage, also in the part in `%`, `‰` or `‱` of the three pressure conditions | It reads octal: `010` is 8. For a percentage and a pressure, on 259 only. `07` has the same value in both, and it reports `08`, so the package writes these two                                                                                                                                                                                                                                                     |
| A time above 0 and below 1 µs, or below 1 ns for `TimerSlackNSec`                                                                                                                                                                                                                                  | It reads 0                                                                                                                                                                                                                                                                                                                                                                                                          |
| 0 for `TimeoutSec`, `TimeoutStartSec` and `TimeoutStopSec` of a service, `JobTimeoutSec` and `JobRunningTimeoutSec`                                                                                                                                                                                | It reads `infinity`                                                                                                                                                                                                                                                                                                                                                                                                 |

A newline and a carriage return are right in a command, `Environment`, `UnsetEnvironment`, `StandardInputText`, `SetCredential`, `OpenFile`, a folder of `StateDirectory` and the keys like it, and a path of `MountImages` and `ExtensionImages`: the renderer writes an escape there. A space, a comma and a quote are right in a name of `SupplementaryGroups`, `Sockets`, `Also`, `Tags`, `LUOSession`, `PassEnvironment`, `UnsetEnvironment` and `OOMRules`, because it writes an escape or quotes there.

`options` of an image in `MountImages` and `ExtensionImages`, and `RootImageOptions`, take a record by partition, such as `{ root: 'ro', usr: 'nosuid' }`. An image with no partitions is its `root`. A partition is one of the eight that have a mount point: `root`, `usr`, `home`, `srv`, `esp`, `xbootldr`, `tmp` and `var`. Another name does not compile, and neither does a text such as `'root:ro'`. systemd reports a name that it does not know and drops its options. It says nothing about `swap` and `root-verity`, for which `partition_mountpoint_table` in `src/shared/gpt.c` of systemd has no mount point (read, not run).

For the four limits of a device (`IOReadBandwidthMax`, `IOWriteBandwidthMax`, `IOReadIOPSMax` and `IOWriteIOPSMax`), a size below one byte is a `RangeError` only in [`setProperties()`](#change-the-limits-of-a-unit-that-runs) and [`SystemdRun`](#run-a-program-as-a-unit-with-no-file), and there `0` is refused too. In a unit file systemd reports both. These four also read a unit as 1000: `'1M'` is 1000000 there, and 1048576 in each other key.

The order of the keys of an object says nothing. Where lines of different keys fill one list of systemd, one key holds the list, and its order stays: `Listen` of a socket, and the `data` of `StandardInput`. The keys `ListenStream` and `StandardInputText` alone do not compile.

```ts
import type { ServiceInput } from '@zukhruf/systemd';

const input = {
  data: [
    { StandardInputText: 'a header' }, // ends with a newline
    { StandardInputData: new Uint8Array([0, 255]) },
    { StandardInputText: 'the rest' },
  ],
} as const satisfies ServiceInput;
```

**The specifiers `%I`, `%J`, `%P` and `%f` unescape the name of the unit.** `TTYPath=/dev/%I`, which systemd's own units use, is therefore a `RangeError`: whoever names the instance could put a newline there, and systemd 263 or 259 reads the text after it as another key of the service. It does so in `SyslogIdentifier`, `UtmpIdentifier`, `PAMName`, `TTYPath`, `RootVerity`, `UserNamespacePath`, `NetworkNamespacePath`, `IPCNamespacePath`, `TemporaryFileSystem`, `LoadCredential`, `LoadCredentialEncrypted`, `LogExtraFields`, and the files of `StandardInput`, `StandardOutput` and `StandardError`. Write `%i` there for the escaped name, or the path itself. For a name with nothing to escape, such as `tty1`, `%i` gives the same text. Each other key takes the four. This is a limit of systemd itself: a template from another source can use them there, so do not let somebody that you do not trust name an instance of it.

These can also bring a newline into those keys, and the renderer writes them, because the name of a unit cannot do it: `%q`, `%y`, `%Y` and the specifiers of /etc/os-release, when a file or a folder of the machine has one there, and `%C`, `%E`, `%S`, `%T`, `%V` and `%s` in a user manager, when root gives that manager such an environment.

The path of an `EnvironmentFile` is one file: systemd reads a wildcard there, so the renderer writes a `\` before `*`, `?`, `[` and `\`.

systemd 259 does not have the words `no-cap-ambient-raise`, `exec-restrict-file` and `exec-deny-interactive` of `SecureBits`, and the `-locked` word of each. It ignores them and says nothing. They compile, because they have no other spelling.

On systemd 263, the journal entry of a service that ends at once can miss its `LogExtraFields`. The manager deletes the file with the fields when the service has ended, and journald can read the line after that. In a probe, the fields were missing after 11 of 150 starts on 263 and after 0 of 150 on 259, which keeps the file.

[`src/render.test.ts`](./src/render.test.ts) writes 50 difficult strings as arguments, variables, input and credentials, and up to 17 paths in five kinds of list, and reads them back from systemd 263 and 259. It also starts a service with the paths of each kind of mount, folder and `EnvironmentFile`.

## Write a service and a timer

`ServiceFile` and `TimerFile` make the text of a unit file from its keys. Neither needs systemd.

```ts
import {
  ServiceFile,
  SystemdAnalyze,
  TimerFile,
  specified,
} from '@zukhruf/systemd';

const analyze = new SystemdAnalyze({ env: process.env, clock: globalThis });
const service = new ServiceFile({
  manager: 'any',
  name: 'com.example.report.service',
  Unit: { Description: 'The weekly report' },
  Service: {
    Type: 'oneshot',
    ExecStart: [['/usr/bin/node', '/home/me/report/main.js']],
    StandardOutput: { append: specified`%h/report/run.log` },
  },
});
const timer = new TimerFile({
  manager: 'any',
  name: 'com.example.report.timer',
  Timer: {
    OnCalendar: [await analyze.calendar('Mon *-*-* 09:00:00')],
    Persistent: true,
  },
  Install: { WantedBy: ['timers.target'] },
});
console.log(service.text, timer.text);
await analyze.verify('--user', { units: [service, timer] });
```

The same keys give the same `text`, whatever their order. A name that systemd does not take is a `RangeError`. The name of a template, such as `worker@.service`, is right here.

`manager` says which managers can read the file. With `'any'`, a key that works only in the system manager, such as `User`, does not compile. With `'system'` it does.

A `Type: 'oneshot'` service takes a list of commands in `ExecStart`, and runs one after the other. Each other type takes one command. These do not compile, because systemd refuses the unit or ignores the key:

- A service with no `ExecStart`. A oneshot service can leave it out when it has a `SuccessAction` that is not `none`, or `ExecStop` with `RemainAfterExit: true`.
- `Restart: 'always'` or `'on-success'`, `ExitType: 'cgroup'` or `RuntimeMaxSec` with `Type: 'oneshot'`.
- `Type: 'dbus'` with no `BusName`, and `Type: 'forking'` with `PrivatePIDs: true`.
- One half of a pair: `RestartSteps` and `RestartMaxDelaySec`, `USBFunctionDescriptors` and `USBFunctionStrings`, or `RuntimeRandomizedExtraSec` with no `RuntimeMaxSec`. `'infinity'` counts as no `RestartMaxDelaySec` and no `RuntimeMaxSec` here.
- `RestartRandomizedDelaySec: 'infinity'`.
- `RefreshOnReload` for extensions alone, with no `ExtensionImages` and no `ExtensionDirectories`.
- A timer with no `On…` key, such as `OnCalendar` or `OnBootSec`.
- `Before` with the name of a device: systemd cannot delay one.
- `DynamicUser` with `WorkingDirectory: '~'`.
- `PAMName` with a `KillMode` other than `'control-group'` and `'mixed'`, or with `PrivatePIDs`.
- `PrivateUsers: 'managed'` with `User`, `Group`, `DynamicUser` or `PAMName`, and any `PrivateUsers` with `UserNamespacePath`.

The last three hold for each unit type that starts processes. Only 263 refuses `PAMName` with `PrivatePIDs` and the pairs of `PrivateUsers`: 259 takes them. `PrivatePIDs: true` compiles for a service only: systemd refuses a socket, a mount and a swap with it.

`PAMName` with no `User` opens the session for the user of the manager. systemd.exec(5) says that systemd ignores it, and systemd 263 and 259 do not.

These do not compile either, and systemd says nothing about them:

- `Persistent`, `RandomizedOffsetSec` or `DeferReactivation` with no `OnCalendar` (systemd.timer(5)).
- `FixedRandomDelay: true` with no `RandomizedDelaySec` (systemd.timer(5)).
- A timer whose `Unit` is a timer.
- `GuessMainPID` with a `Type` that is not `forking`, and `ReloadSignal` with one that is not `notify-reload` (systemd.service(5)).
- `DefaultInstance` in a unit that is no template (systemd.unit(5)).
- An `[Install]` section with no target, no `Alias` and no `Also`.

These are a `RangeError`, because systemd ignores a key and does not say so:

- A `RestartSec` of 0 with a `RestartMaxDelaySec`, or one that is equal to it: the delay never grows.
- `PrivateNetwork: true` with a `NetworkNamespacePath`, and `PrivateIPC: true` with an `IPCNamespacePath`: systemd ignores the first (systemd.exec(5)). The two are a `RangeError` in a socket, a mount and a swap too.

These compile, and systemd can still refuse, change or ignore them. `SystemdAnalyze.verify()` tells you about each, except for a `Unit` that ends in `.timer`:

- A `WorkingDirectory` below `/proc`, `/sys` or `/dev` with `ProtectSystem`. systemd refuses the unit.
- A `RestartSec` that is longer than `RestartMaxDelaySec`. systemd lowers it. With no `RestartSec`, the first delay is `DefaultRestartSec=` of the manager, 100ms where nobody set it, and systemd lowers that one too when it is the longer one.
- `RefreshOnReload` for extensions that have no version to pick. systemd refreshes only one with a path such as `/srv/tools.raw.v`.
- `RefreshOnReload: ['credentials']` in a service with no credential.
- `` Unit: specified`…` `` of a timer or a path whose text ends in no unit type, or that is `%n`, the unit itself. systemd ignores the key, and starts the service of the unit's own name. One that ends in a specifier can work: systemd takes `job@%i` for the instance `a.service`, and ignores it for `a`.

In the template `report@.timer`, `` Unit: specified`job@%i.service` `` starts one service for each instance. `BusName` and `PIDFile` go with each `Type`. When the main process ends, systemd takes the process that the `PIDFile` names as the new one.

**The sandbox of a user manager can be absent, and systemd says nothing.** Where the sysctl `kernel.apparmor_restrict_unprivileged_userns` is 1, the default of Ubuntu, `PrivateTmp`, `ProtectSystem`, `ProtectHome` and `PrivateNetwork` protect nothing and the service starts. With `BindReadOnlyPaths` or `TemporaryFileSystem` it ends with 226/NAMESPACE. Check it before you trust them: `sysctl kernel.apparmor_restrict_unprivileged_userns`. In the system manager they work.

`WakeSystem` wakes a machine that sleeps from the system manager. That a timer of a user manager wakes one is not proved.

## Write a socket, a path, a target and a slice

```ts
import {
  PathFile,
  SliceFile,
  SocketFile,
  TargetFile,
  specified,
} from '@zukhruf/systemd';

const echo = new SocketFile({
  manager: 'any',
  name: 'com.example.echo.socket',
  Socket: {
    Listen: [
      { ListenStream: specified`%t/echo.sock` },
      { ListenStream: '127.0.0.1:7007' },
    ],
    Accept: true,
    MaxConnections: 16,
  },
  Install: { WantedBy: ['sockets.target'] },
});
const inbox = new PathFile({
  manager: 'any',
  name: 'com.example.inbox.path',
  Path: { DirectoryNotEmpty: ['/home/me/inbox'], MakeDirectory: true },
  Install: { WantedBy: ['paths.target'] },
});
const all = new TargetFile({
  manager: 'any',
  name: 'com.example.target',
  Unit: { Wants: [echo.name, inbox.name] },
});
const slice = new SliceFile({
  manager: 'any',
  name: 'example.slice',
  Slice: { CPUWeight: 50, MemoryMax: '50%' },
});
console.log(echo.text, inbox.text, all.text, slice.text);
```

A service gets the sockets of `Listen` in the order of the list. With `Accept: true`, systemd starts one instance of `com.example.echo@.service` for each connection. Without it, one service gets all sockets: the one of the socket's own name, or its `Service`. A path unit starts the service of its own name, or its `Unit`.

An address is a path, `@name`, a port, `127.0.0.1:80`, `[::1]:80`, `[fe80::1]:80%eth0` or `vsock:2:80`. In a `specified` template, the `%` before an interface is `%%`. The key says the type of the socket, so an address such as `vsock-dgram:2:80` does not compile. In a `specified` template, a word that is not the type of the key is a `RangeError`: systemd drops it and says nothing.

These do not compile, because systemd refuses the unit or ignores the key:

- A socket with no address in `Listen`, and a path unit with nothing to watch.
- With `Accept: true`: an address that is no `ListenStream` and no `ListenSequentialPacket`, `SocketProtocol: 'udplite'`, and each of `Service`, `DeferTrigger`, `DeferTriggerMaxSec`, `FlushPending`, `PipeSize`, `Writable`, `MessageQueueMaxMessages` and `MessageQueueMessageSize`.
- Without it: `MaxConnections`, `MaxConnectionsPerSource` and `XAttrAccept`, and `DeferTriggerMaxSec` with no `DeferTrigger` (systemd.socket(5)).
- One of `MessageQueueMaxMessages` and `MessageQueueMessageSize` alone.
- A path unit whose `Unit` is a path, `MakeDirectory: true` with only `PathExists` and `PathExistsGlob`, and `DirectoryMode` with no `MakeDirectory: true` (systemd.path(5)). For `PathExistsGlob` only `path_spec_mkdir()` in `path.c` of systemd says it (read, not run).
- `FailureAction`, `FailureActionExitStatus` and the three `StartLimit…` keys in the `Unit` of a target, a slice or a device. None of them has a start limit or goes to a failed state. For a failure action, and for the start limit of a device, that is in `unit.c`, `slice.c` and `device.c` of systemd (read, not run). `OnFailure` of a target works: a dependency that fails starts it.
- `OnFailure` and `OnFailureJobMode` in the `Unit` of a slice or a device: neither can fail.
- `Slice` in the `Slice` of a slice: the name `a-b.slice` says that it is in `a.slice`.

These are a `RangeError`, because systemd ignores the key and does not say so:

- `Writable: true` when `Listen` has no `ListenSpecial`.
- `PrivateNetwork: true` with a `NetworkNamespacePath`, and `PrivateIPC: true` with an `IPCNamespacePath`, as in a service.
- `MessageQueueMaxMessages` and `MessageQueueMessageSize` when `Listen` has no `ListenMessageQueue`, and 0 or less for one of them: `mq_address_create()` in `socket.c` of systemd then uses neither (read, not run).
- `PipeSize` when `Listen` has no `ListenFIFO`.
- `SocketProtocol` when no address uses it: `udplite` needs a `ListenDatagram` with a port of the internet protocol, and the others a `ListenStream` with one. 259 cannot open such a socket. `mptcp-auto` is since 263.
- `Priority`, `IPTTL` or `Mark` below -1. systemd keeps the number, and `socket_apply_socket_options()` in its `socket.c` applies only one that is 0 or more (read, not run). -1 is its own "not set", and in a drop-in the only way back to it.

A drop-in that resets `Listen` and gives the addresses is checked in the same way. One that adds to `Listen` is not: the package cannot see the addresses of the unit.

These compile, and `SystemdAnalyze.verify()` tells you what systemd does:

- `MaxConnections: 0`. systemd refuses the unit. It ignores a number that is below 0 or not whole.
- `Symlinks` when `Listen` does not have exactly one path of a socket or a FIFO. systemd refuses the unit.
- The name of a slice that has a `@` or an empty part, such as `a--b.slice`. systemd refuses the unit.

## Write a mount, an automount, a swap and a device

```ts
import {
  AutomountFile,
  DeviceFile,
  MountFile,
  SwapFile,
} from '@zukhruf/systemd';

const mount = new MountFile({
  manager: 'system',
  Mount: {
    What: '/dev/disk/by-label/data',
    Where: '/mnt/data',
    Type: 'ext4',
    Options: 'noatime',
  },
});
const automount = new AutomountFile({
  Automount: { Where: '/mnt/data', TimeoutIdleSec: '10min' },
  Install: { WantedBy: ['multi-user.target'] },
});
const swap = new SwapFile({
  Swap: { What: '/var/swapfile', Priority: 5 },
  Install: { WantedBy: ['swap.target'] },
});
const device = new DeviceFile({
  manager: 'system',
  device: '/dev/sdb1',
  Unit: { Wants: [mount.name] },
});
for (const file of [mount, automount, swap, device])
  console.log(`# ${file.name}\n${file.text}`);
```

Output:

```
# mnt-data.mount
[Mount]
Options=noatime
Type=ext4
What=/dev/disk/by-label/data
Where=/mnt/data

# mnt-data.automount
[Automount]
TimeoutIdleSec=10min
Where=/mnt/data

[Install]
WantedBy=multi-user.target

# var-swapfile.swap
[Swap]
Priority=5
What=/var/swapfile

[Install]
WantedBy=swap.target

# dev-sdb1.device
[Unit]
Wants=mnt-data.mount

```

**There is no `name` here.** systemd refuses a unit whose name is not the one of its path, so the class makes the name from `Where`, `What` or `device`, as [`pathUnitName`](#name-a-unit) does. None of these types has a template, so `DefaultInstance` does not compile.

- An automount mounts at the first use of its folder, and unmounts after `TimeoutIdleSec` without one. `autofs_set_timeout()` in `automount.c` of systemd rounds that time up to whole seconds for the kernel, so `500ms` is one second (read, not run). The mount of the folder is a unit of its own: install both in one call.
- Only the system manager and the user manager of root start an automount or a swap (systemd.automount(5), systemd.swap(5)). So both files always have `manager: 'system'`, and a `UserManager` does not take them.
- A `MountFile` can have `manager: 'any'`. The user manager of a normal user loads it, and the start fails with the result `exit-code`.
- The kernel makes a device, so a `DeviceFile` only has keys for one, and no section of its own. The units of `Wants` start when the device appears. A reload does not start them for a device that is there already.
- `Delegate` and `PrivatePIDs: true` do not compile in a mount and a swap.
- `PrivateNetwork: true` with a `NetworkNamespacePath`, and `PrivateIPC: true` with an `IPCNamespacePath`, are a `RangeError` in a mount and a swap, as in a service.

`Options` with an option that works only in `/etc/fstab` is a `RangeError`, because systemd ignores it in a unit and says nothing: `auto`, `noauto`, `comment=systemd.automount`, `comment=systemd.device-timeout`, and the `x-systemd.` options that systemd-fstab-generator(8) reads. That a unit ignores the two `comment=` options is not proved. A unit has a key for most of them, such as `Wants` for `x-systemd.wants`. A mount can have `x-systemd.device-bound` and `x-systemd.graceful-option`, which `mount.c` of systemd reads there too (read, not run). In a swap each option that begins with `x-systemd.` is a `RangeError`.

These compile, and depend on systemd:

- It uses the `pri=` in the `Options` of a swap, and not the `Priority` beside it (systemd.swap(5)), and says nothing.
- It refuses a mount of `/proc`, `/sys`, `/dev` or `/sys/fs/cgroup`, and an automount of `/`. `SystemdAnalyze.verify()` gives its words.

The tests prove the text and the name. A container starts none of these units. In a probe, systemd 263 and 259 loaded each file, and the start of each one worked in the virtual machine.

## Change a unit of somebody else

`DropInFile` makes the text of `<unit>.d/<name>.conf`. The type of `unit` decides which section and keys compile.

```ts
import { DropInFile } from '@zukhruf/systemd';

const limits = new DropInFile({
  manager: 'any',
  unit: 'nginx.service',
  name: '10-limits.conf',
  Service: {
    MemoryMax: '1G',
    ExecStartPre: { reset: true },
    ExecStart: {
      reset: true,
      then: [['/usr/sbin/nginx', '-g', 'daemon off;']],
    },
  },
});
console.log(limits.text);
```

| `unit`            | Which units read it                                                          |
| ----------------- | ---------------------------------------------------------------------------- |
| `'nginx.service'` | That unit. For a template such as `'worker@.service'`, each of its instances |
| `'foo-.service'`  | Each service whose name starts with `foo-`                                   |
| `'service'`       | Each service                                                                 |

systemd reads the files in the order of their names, whatever their folder. Of two files with one name it reads only the one for the more specific unit, so a `10-limits.conf` for `nginx.service` hides a `10-limits.conf` for `service`.

A drop-in adds to a list, and changes any other value. `reset` first takes away what the unit and the files before this one say. What the same file gives stays, because every reset is written before the first value. `ExecStart` needs it: a service that is no `oneshot` and has two programs is refused.

- Dependencies such as `After` and `Wants` have no `reset`, because systemd cannot take one away. Neither have most keys with one value, such as `PrivateTmp`, `RestartSec` and `Type`: give the value that you want.
- `CapabilityBoundingSet`, `Delegate` and `StandardInput` need a `then` after a `reset`. With no value, the first leaves no capability, the second turns the delegation on, and the third changes no input but `data`.
- `OOMScoreAdjust`, `TimeoutAbortSec`, `MemoryLow`, `MemoryMin` and the `StartupMemory…` keys have no `reset`: the value alone says the same, and their empty value is not the default. An empty `StartupMemoryMax`, for example, takes the memory limit away while the machine starts.
- systemd keeps some keys in one place and empties them together. Such a family has one key that resets it, and its members have no `reset`: `Timer: { Timers: { reset: true }, OnCalendar: […] }`. The families are `Conditions`, `Asserts`, `Timers`, `Paths`, `BindMounts`, `LoadCredentials`, `SetCredentials`, `IOSchedulingClassAndPriority`, `CPUSchedulingPolicyAndPriority`, and `RuntimeDirectoryAndMode` with the same for `State`, `Cache`, `Logs` and `Configuration`. After a reset of `RuntimeDirectory` or one of the other four, the mode of its folder is 0755, so give the mode of a private folder again.
- In `Install`, a reset takes away the list of its key. `Also` has none, because systemd does nothing with an empty one.
- A slice has no reset of `TasksMax`: give `'infinity'`.
- systemd 259 ignores a reset of `SocketProtocol`.
- A drop-in for a swap or an automount takes only `manager: 'system'`.

`Install` does not compile in a drop-in for a type or for a name prefix such as `foo-.service`, because `systemctl enable` never reads it there. `DefaultInstance` compiles only for a template. For a name whose type does not say it, such as a `ServiceName`, both are a `RangeError`. A name that ends in `-` is refused also when a unit of that name is there, though `systemctl enable` would read the section then: the name nearly always means the prefix, and nothing tells the two apart. Write the section in the file of that unit.

These are a `RangeError` too: a name that starts with a dot, which systemd never reads, a name with a `/`, and an option of a mount or a swap that works only in `/etc/fstab`, such as `noauto`.

These compile, and depend on the unit that the file changes:

- systemd ignores the `Unit` of a drop-in for a timer or a path that has a `Unit` already, and says so in the journal.
- With another `Where` of a mount or `What` of a swap, the name of the unit is wrong, and systemd refuses it.

## Name a unit

```ts
import { instanceName, pathUnitName } from '@zukhruf/systemd';

instanceName('worker@.service', 'a/b'); // worker@a-b.service
pathUnitName('/home/me/data', 'mount'); // home-me-data.mount
```

`instanceName` names one instance of a template, as `systemd-escape --template=` does. `pathUnitName` names the unit of a path, as systemd does. Neither needs systemd. A test compares both with `systemd-escape` of 263, for 400 generated texts.

- A `/` becomes `-`. ASCII letters, digits, `:`, `_` and `.` stay, except a `.` at the start. Every other character, `-` too, becomes `\x` and two digits for each of its UTF-8 bytes.
- `pathUnitName` leaves out repeated and trailing slashes, each `.` component, and each `..` that comes before the first folder. The name of `/` is `-`.
- A name of `pathUnitName` with more than 255 characters is cut to 255 and ends in a hash, such as `…_8ed9289ad2a9bb4b.mount`. systemd gives the mount of that path the same name. `systemd-escape --path` prints the long name, which no unit can have.
- `instanceName` throws a `RangeError` for an instance with no text, for a template that is not valid, and for a name of more than 255 characters. `pathUnitName` throws one for a `..` after a folder, for a component of more than 255 bytes, and for a path of more than 4095 bytes, and its message does not have the path. Both do so for a NUL and for half of a surrogate pair, which no argument of a program can hold.

`pathUnitName` takes an `AbsolutePath`. `isAbsolutePath` narrows a `string` to it:

```ts
import { join } from 'node:path';

import { isAbsolutePath, pathUnitName } from '@zukhruf/systemd';

const path = join('/home/me', 'data');
if (!isAbsolutePath(path)) throw new Error(`${path} is not absolute`);
pathUnitName(path, 'mount'); // home-me-data.mount
```

## Install unit files

`UserManager` is the manager of the user of this process, and `SystemManager` the one of the machine, whose changes need root. Each is a `Manager`, and also has a folder of unit files on this machine.

```ts
import { UserManager } from '@zukhruf/systemd';

const user = new UserManager({ env: process.env, clock: globalThis });
await user.install([service, timer]);
const names = await user.installed(); // each regular unit file in the folder
await user.uninstall(names.filter((name) => name.startsWith('com.example.')));
if (!(await user.lingering()))
  console.error('These units stop when you log out.');
```

Give all units that belong together in one call, such as a timer and its service. A unit with an `[Install]` section is started and enabled. A unit without the section is only written, because another unit starts it. A `UserManager` takes only files with `manager: 'any'`.

An install does this, in this order:

1. It waits for the [lock](#two-calls-on-one-manager) of the manager, and holds it to the end.
2. It looks for what would stop it: a mask or a symlink at the place of a file, a file that systemd reads first, and [the unit that your process runs in](#install-from-inside-a-unit).
3. It writes down which units it begins to change, and disables them. This also takes the symlinks of the old `[Install]` section away.
4. It writes each file whose bytes differ, and reloads the manager.
5. It looks again, because only now systemd knows the new files: whether it loads each unit, and from which file, and whether the call would end your process.
6. It stops, in one call, each unit that lost its `[Install]` section, and each socket that changed, or that is down while its service runs, with that service.
7. It restarts each changed unit in one call, so units that need each other work together, with the exceptions below. For changed units, the order of the files in the call does not matter for `Requisite=`. A socket and its service start in whatever order the call has them. Then it starts the others that are down.
   - A new or changed unit with `Requisite=` for a target of the same call that is down makes the install reject (zukhruf #11086). Start the target before the install, or install it alone first, with an `[Install]` section. The same goes for a changed unit with `Requisite=` for a unit of the call that is down with an unchanged file: start that one first. (The way out and the unchanged file are read in the code of this package, not run.)
   - On systemd 259, a socket with `Requires=` for a second service of the call can be down after an install that resolves: list that service before the socket's own service (zukhruf #11086).
   - On systemd 259, a socket with `Requisite=` and `After=` for a unit that only its own service starts makes the first install reject, and the same call again resolves, because the unit runs by then. When that unit stops with the service, as with `PartOf=`, each call rejects (read, not run). systemd 259 fails that socket in each order, also with no install. Without that `After=`, the first install resolves.
   - On systemd 259, two units that name each other in `Requisite=` can stay down when the install only starts them: when its stop of a socket or a service took both down, or when both were down with unchanged files (the second is read, not run). Then the install rejects.
   - On systemd 259, two more shapes can make the install reject (read, not run): two sockets that each start the service of the other one, and, with unchanged files, a unit listed before a socket when both have `Requisite=` for a unit that only the service of that socket starts.
8. It enables all units of the call that have the section, together. So a unit is enabled only after it started.

A second install of the same files writes, starts, stops and reloads nothing, with three exceptions. It starts a unit that is not active, and for a socket it first stops the service that runs. It restarts a unit that is not enabled, as after a `disable()`. It reloads the manager when systemd says that a unit of the call needs it, and always for a template. So a service that ends by itself runs at each install, unless it is a `Type=oneshot` that ended well.

`folder()` asks the user manager, because the `XDG_CONFIG_HOME` of your process does not move its folder. A system manager uses `/etc/systemd/system`. With `runtime: true`, each call works on the folder and the symlinks in `/run`, which a reboot empties. Give `uninstall()` the same `runtime` as the install. Each folder that a call makes for unit files has mode 0755, whatever your umask, and the folder of the [lock](#two-calls-on-one-manager) has 0700. A folder that was there keeps its mode.

`lingering()` says whether the user manager runs with nobody logged in. It only reads: `loginctl enable-linger` turns it on. Without it, the units stop when you log out.

The name of a unit can have 214 characters here, not 255, because the file is first written under a longer name beside its place (zukhruf #10501). A longer one rejects with `ENAMETOOLONG`. systemctl enables no unit in a folder whose path has a `..`, as an `XDG_CONFIG_HOME` of the user manager can give one: such an install rejects with a `ProgramFailedError` of `enable`.

On NixOS, `/etc/systemd/system` is a part of the system that Nix builds, so use a `UserManager`. Do not put `process.execPath` in `ExecStart`: it is a path in the Nix store, which a garbage collection can delete. `/run/current-system/sw/bin/node` follows the system.

### What an install does with a unit that is there

- What counts is the header `[Install]` in the text of the file, the old one and the new one. `install()` does not see a section that only a drop-in has, and no symlink of `addWants()`: `UnitFiles.enable()` and a start are then yours.
- **An install can remove a symlink of `addWants()` or `addRequires()`.** When it begins to change a unit whose old file has an `[Install]` section, it runs `systemctl disable`, which removes each symlink to the unit in the folder of the install, whoever made it. An install with a template runs `systemctl reenable` on its enabled instances that have no file of their own, also when no file changed. That removes such a symlink too (systemctl(1), `disable` and `reenable`). Both verbs follow `Also=` to other units. For a symlink of `addWants()`, the loss is probed for an instance of a template, for the unit itself and for a unit that `Also=` names. Call `addWants()` or `addRequires()` again after the install.
- **Its file changed, and the new one has an `[Install]` section:** the unit gets a restart. The restart comes after the reload, so the `ExecStop=` of the old file does not run. A unit that requires it and was active is active again after it, but not a socket whose service runs: the install resolves and the socket is down. When the socket is in the call, the same call again repairs it. Else stop that service and start the socket.
- **The new file has no `[Install]` section, and the old one had one:** the install stops the unit. A unit that requires it and was active starts again, and brings it back.
- **Neither file has the section:** the unit goes on running, unless the list `unfinished` of [an install that did not finish](#when-an-install-does-not-finish) has it: then the install stops it. The command that runs ends as it began, and each command after it comes from the new file. When the new file does not have the command that runs, systemd skips the rest of `ExecStart=`, and the result is still `success`.
- **It refuses a stop,** with `RefuseManualStop=yes`: it goes on running. The command that runs ends as it began, and each command after it comes from the new file (probed for a service with no `[Install]` section; for one that refuses a stop, it comes from `service_deserialize_exec_command()` in `service.c` of systemd: read, not run). `uninstall()` stops it. One with `RefuseManualStart=yes` gets no start and no restart, and is only enabled.
- **A slice or a target** gets a start and no restart. The reload gives a slice its new limits, and the services in it go on. The start of a target starts its new `Wants=`.
- **A socket whose file changed:** the install stops the socket and its running service in one call and starts the socket again, because systemd starts no socket whose service is active. Clients are refused in between, and the next connection starts the service. With `Accept=yes` in the old and in the new file, the open connections go on. With it only in the new file, the service of the old file stops (probed).
  - A unit that requires the socket or the service, is bound to it or is a part of it, and was active, is active again after it, also one outside the call. These stay down, and the install resolves and [does not name them](#what-an-install-does-not-promise):
    - One with `RefuseManualStart=yes`, unless another unit that starts again starts it.
    - One outside the call that has only `Requisite=` for the socket or the service, unless another unit that starts again starts it (this `unless` is read, not run).
    - One outside the call with `Requisite=` for another unit that stays down, and each unit outside the call that needs it.
    - One outside the call that needs a unit which is gone, such as one whose file somebody removed.
    - A scope, because systemd starts no scope a second time.
    - Another unit of `systemd-run` that systemd forgets at its stop. systemd keeps a service or a timer of `systemd-run` whose program failed, or that another unit in memory names, and the install starts that one again.
  - On systemd 259, two units outside the call that name each other in `Requisite=` can make the install reject with a `ProgramFailedError`. systemd 259 starts such a pair in one of its two orders only, also with no install.
  - When a unit outside the call that the stop took down has `Requires=` or `BindsTo=` for a unit which is masked, or whose file systemd refuses, the install rejects with a `ProgramFailedError` (read, not run).
  - A unit of the call that has an `[Install]` section and `Requisite=` for the service brings the service back: when the service ran, it starts again with the socket and does not wait for a client. When it did not run, as in a first install, that unit cannot start and the install rejects, because `Requisite=` starts nothing. Install the socket and the service first and let a client connect, or use `Requires=`. The install also rejects when the service has `RefuseManualStart=yes`, and the same call does not repair that (read, not run).
  - A socket that requires the changed one and whose own service runs cannot start again, so the install rejects with a `ProgramFailedError`. When that socket is in the call, the same call again repairs it. When it is outside the call, stop its service first, and make the same call.
  - When the new file names another service, the old one stops too. It comes back when a unit that ran requires it, when it ran and is in the call with an `[Install]` section, or when it ran and a unit of the call with that section has `Requisite=` for it. Else it stays down, also when it is in the call without the section.
  - The service of a socket that you uninstalled, or that lost its `[Install]` section, goes on and holds the address. Stop or uninstall it too.
- **A socket with `Accept=no` whose file is the same, but that is down while its service runs,** as after a `systemctl stop` of the socket: the install does the same as for a changed one. It stops the service and starts the socket, and the next connection starts the service. A socket with `RefuseManualStart=yes` is only enabled, and its service goes on. When the socket or the service has `RefuseManualStop=yes`, the install rejects with a `ProgramFailedError`, and so does the same call again, until the service has ended.
- **A oneshot service that is enabled and ended well** has run, so an install does not start it again until its file changes. But systemd runs it again, with an unchanged file, when a unit that requires it gets a start or a restart, also from an install. One with `RemainAfterExit=yes` runs again when it is not active. The install that starts it waits until its program ends.
- **A oneshot service whose file changed,** such as a migration, runs once, also when a changed service of the call requires it. On systemd 259 it can run twice: systemctl sends one request for each name there, so the oneshot can end before the request for the other unit comes, which then starts it again.
- **The file of a template** starts nothing. The instances that are enabled get the symlinks of the new `[Install]` section. Those that run go on: the command that runs ends as it began, and each command after it comes from the new file.

An install does not write over what is not its own. A mask in the folder is a symlink to `/dev/null` or an empty file, and rejects with `UnitMaskedError`. Any other symlink at the place of a file, as `systemctl link`, an `Alias=` or home-manager make one, rejects with `UnitLinkedError`.

systemd reads its folders in the order of `UnitPath`, and loads the first file of a name. The folder that stays comes before the one in `/run`, and a transient unit, such as one of `systemd-run`, comes before both. systemd says nothing about the file that it leaves out. So an install looks into the folders that come first, and rejects with `UnitShadowedError` before anything changes when `by` has the name: a file, an alias, or a symlink that points at nothing. The unit goes on. To go on, remove `by` or wait until the transient unit ends, and install again. Only a symlink that points at the file of the call passes. For a unit with an `[Install]` section, `enable` then rejects: "Refusing to operate on linked unit file". Remove that symlink. After the reload the install also asks which file systemd loaded, because another program can write one in between.

A start of a service with `Type=simple` resolves before systemd knows whether its program works, so such an install succeeds when the program fails at once. With `Type=exec` a program that is missing rejects.

### When an install does not finish

**Make the same call again when the cause is gone: it finishes the install.** Or call `uninstall()` with the same names, which removes all of it. This holds after an error, after a signal and after a kill. For [a service with a quota key](#what-an-install-does-not-promise), `uninstall()` rejects too until its folder is there. That the next call finishes the work after a kill in the middle of a `systemctl` is not proved: that `systemctl` goes on for a moment, and the lock is free by then. A failed install is not rolled back.

The next call knows what is left from three lists. They are files beside the lock:

| List         | What an install writes on it                                                                                                                                                                                                             | What the next install of that unit does                                                                                                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unfinished` | Before its first change: each unit of the call that it will start again or stop                                                                                                                                                          | It does so, whatever systemd says about the unit                                                                                                                                                         |
| `stop-list`  | Before its first change: the services that start by the old files of the sockets that it restarts. No file names them after the write                                                                                                    | It stops them, because they can hold the address of the socket                                                                                                                                           |
| `start-list` | Before it stops something: which other running units the stop takes down and a start brings back, and which services of the sockets that it restarts start again for a unit with `Requisite=`. Nothing says after the stop that they ran | It starts those that are down, that are stopping or that have a job in the queue, such as a stop that waits. Also one that you stopped by hand in between. One that is gone or refuses a start gets none |

When an install finishes, it takes its units off `unfinished`, and what they wrote off the other two lists. Two calls also take a unit off a list when another unit is the cause of its line:

- An `uninstall()` takes its units off all lists, with each instance of its templates that has no file of its own. But a name stays on `unfinished` while the folder that stays or the one in `/run` still has a unit file, a linked unit file or a mask of that name. A mask that the kernel does not follow, such as one behind 41 symlinks, does not count (read in the code of this package, not run; zukhruf #11075).
- An install that takes the `[Install]` section of a unit away takes that unit off `start-list`, just before it finishes. A line of `stop-list` stays, because the unit is still there and can hold the address of a socket.

A reboot empties the lists. After it, the same call still restarts each unit that is not enabled. The lists of a user manager are in `/run/user/<uid>`, which logind removes when the user has logged out fully and does not linger (pam_systemd(8)). That the lists are empty after such a logout is not proved.

What a failed install leaves:

| The install rejects with                                                                                                                                                                                            | What is on the machine                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RangeError` for a name, for two files of one name, or for an empty text                                                                                                                                            | Nothing changed                                                                                                                                                                                                                                                                         |
| `PermissionDeniedError` of the lock, `ManagerUnavailableError` because nobody reaches the manager when the call begins, or `ProgramFailedError` of `whoami`, because the call cannot learn the unit that it runs in | No unit and no unit file changed                                                                                                                                                                                                                                                        |
| `UnitMaskedError`, `UnitLinkedError` or `UnitShadowedError`                                                                                                                                                         | Nothing changed. Only when another program made the mask or the file after the install looked, it is as for `UnitRefusedError`                                                                                                                                                          |
| `CallerUnitError`                                                                                                                                                                                                   | `found` says it: see [the next section](#install-from-inside-a-unit)                                                                                                                                                                                                                    |
| An error of a write: `PermissionDeniedError` for a folder that this process may not write, or an error of Node.js, such as `ENAMETOOLONG`                                                                           | The files before it are written. No changed unit is enabled, and what ran goes on running its old program. When a user manager may not write the folders of the symlinks either, `disable` already rejects with `PermissionDeniedError`: no file is written, and the units stay enabled |
| `ManagerUnavailableError` because the manager went away after the first change, or another error of the reload                                                                                                      | The work until then: the changed units can be disabled, and no file or each file is written. The manager can still have the old ones                                                                                                                                                    |
| `UnitRefusedError`                                                                                                                                                                                                  | Each file is written. No changed unit is enabled, and what ran goes on running its old program                                                                                                                                                                                          |
| `ProgramFailedError` of a start                                                                                                                                                                                     | Each file is written. The other units of the call can be started. No changed unit of the call is enabled, so none starts at the next login. With `Restart=`, systemd can go on trying the one that failed                                                                               |
| `ProgramFailedError` of `enable`, such as an `Alias=` that is taken                                                                                                                                                 | Each unit runs from its new file, and some of the symlinks can be there. The same install starts the changed units again and rejects, until the cause is gone                                                                                                                           |
| The reason of the signal                                                                                                                                                                                            | A part of the work. A job that systemd has goes on                                                                                                                                                                                                                                      |

systemd counts the starts of a unit, and refuses each one after 5 in 10 seconds. An install clears this count before it starts a unit, so the limit does not stop it. Two kinds of units are not cleared. At the limit of one of them, the install rejects with a `ProgramFailedError` until the time has passed:

- A timer that has a file, because systemd would forget its last run.
- A unit of `systemd-run` that is not `active` just before the install stops something, because systemd could forget the unit. An example is one that a call which ended early left down as failed. Another is one that is still `activating`: with `StartLimitBurst=1` the install rejects for it, and with 2 or the default limit it resolves when the unit had started only once in the interval.

### Install from inside a unit

**A call cannot stop or restart the unit that it runs in.** It would end itself in the middle, and the next one too. The same goes when systemd stops or restarts your unit with another unit of the call. When a job of the call waits for a job of your unit, it can be that neither ever ends. So `install()` and `uninstall()` reject with `CallerUnitError`. Its `unit` is the unit that your process runs in, and its `found` says how far the call came:

| `found`              | Why                                                                                                                                                                                                                                                   | What is true now                                                                                                                                                                                                                                                                                                                                                                                            | What to do                                                                                                   |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `'before the write'` | The call would stop or restart your unit                                                                                                                                                                                                              | Nothing changed                                                                                                                                                                                                                                                                                                                                                                                             | Make the call from elsewhere                                                                                 |
| `'after the reload'` | The package can see it only now. A new file says it, such as a new socket for your unit, or a unit with `Conflicts=`, also one that a unit of the call pulls in. Or a restart of the call starts a unit again that passes another restart on to yours | Each file is written. Nothing stopped or started, and no changed unit is enabled                                                                                                                                                                                                                                                                                                                            | Make the same install from elsewhere. It finishes this one                                                   |
| `'in the queue'`     | A job of the call waits for a job of your unit: its start, its stop or its reload                                                                                                                                                                     | The jobs that systemd has stay in its queue, and it does them when your unit has started, stopped or reloaded. After an `install()`, each file is written and no changed unit is enabled. After an `uninstall()`, the units are disabled. Their files are all still there, or all gone when the stop that waits is the one of a unit with `RefuseManualStop=yes`, because that stop comes after the removal | Make the same call from elsewhere, or from inside when that job of your unit has ended. It finishes this one |

systemd has no dry run of what a call would stop. So the package reads the answer from the relations that systemd reports, and when these cannot say it, it refuses the call. This is on purpose: you can make a refused call again from elsewhere, and a call that ends its own process stops in the middle.

These known calls are refused, although they would work:

- **A job of your unit would end by itself** (`'in the queue'`), such as an `ExecReload=` or an `ExecStartPost=` that runs for some seconds. systemd does not say whether that job needs your process.
- **A unit that the call restarts only over another one has `PropagatesStopTo=` your unit** (`'before the write'`). systemd stops your unit only when the call names that unit itself.
- **On systemd 263, a restart reaches your unit only over a unit that is down and that another restart of the call starts again** (`'after the reload'`). systemd 259 restarts the units of a call one after the other, so there the second restart can reach your unit.
- **A changed socket refuses a restart, and a stop of its old service would stop your unit** (`'before the write'`).
- **Only the new file of a unit refuses a restart,** with `RefuseManualStop=yes` or `RefuseManualStart=yes` (`'before the write'`). The install would not restart that unit, but before the write the package knows only the file that is there.

Two known calls are not refused and end your process, also on systemd 254 and later:

- **Your unit has `StopWhenUnneeded=yes`,** and the call stops the last unit that needs it.
- **Your unit requires the service of a changed socket, and a client starts that service after the package looked and before the stop.** The stop of the service then reaches your unit.

What counts, and what does not:

- **An install that has nothing to stop, restart or start goes through,** also when your own unit is in the call and is still starting. So does an `uninstall()` of a unit that is down.
- **A changed unit that is down counts when your unit requires it,** is bound to it, is a part of it or has `Requisite=` for it, because its restart restarts your unit. The restart does not go on behind another unit that is down: when your unit requires an ended oneshot service that is down, and only that one requires the changed unit, the install goes through, unless another restart of the call starts that oneshot service again. The stop of a unit that runs does go on behind it, so there the call rejects.
- **A changed unit that refuses a restart does not count before the write,** because the install does not restart it. This is one whose file on the machine has `RefuseManualStop=yes` or `RefuseManualStart=yes`. When the new file takes that away, the call can reject after the reload.
- **A process that is in no unit of the manager is not checked,** because the call can stop no unit that it runs in. When `systemctl whoami` fails for another reason, such as too many open files, the call rejects with that error, and no unit file changed.

To update a daemon from inside, run the install in a transient unit of its own, and do not wait for its end:

```ts
import { SystemdRun } from '@zukhruf/systemd';

const run = new SystemdRun(['--user'], { env: process.env, clock: globalThis });
await run.service({
  name: 'com.example.update.service',
  Service: { Type: 'exec', ExecStart: ['/home/me/bin/update'] }, // calls install()
});
```

With `Type: 'exec'`, the call resolves when the program started.

From a unit that is starting, such as a oneshot at boot, you can install units that do not wait for it. For a unit with `After=` your own, use the transient unit above. Before an install stops something, it tries whether its active units would wait, and then rejects with nothing stopped. The job of that trial stays in the queue. So until the same call again, systemd can start a unit that ended in the meantime without what that unit requires. The same happens to a unit that ends after the package asked whether it is active and before the trial. When the call goes on, that lasts only until it starts the unit itself. The wait of a unit that is not active yet, or of one that only a dependency pulls in, shows after the stop. A unit outside the call can then be down until the same call finishes.

The call asks only its own manager for your unit. For a `SystemManager`, a service of a user manager is `user@<uid>.service`. When nobody reaches the manager for this question, the call rejects with `ManagerUnavailableError` and has written no unit file. When the manager goes away later, see [what a failed install leaves](#when-an-install-does-not-finish).

Each `install()` and `uninstall()` that gets as far as this question runs one `systemctl whoami` for it, also from outside a unit. A call that rejects earlier runs none, such as an install of a masked unit. From inside a unit, the call also runs at least one `systemctl show` for each relation that the checks follow, of each unit that they reach. It runs at least one more for the state of each unit that they find over a restart or a start, and, before the first change, for the state of each unit that the call itself would stop. So the cost grows with the number of those units. It is not measured.

The package cannot see these. Give a call that can meet one of the first two a `signal`:

- **Your unit waits for the transient unit.** With `wait`, or with a `--scope` beside a unit that is starting, each waits for the other for ever.
- **Two calls wait for each other's lock.** When an install starts a unit that waits for a unit whose program also calls this package, neither ends. The same goes for a oneshot service of the call whose own program calls it.
- **Your unit, below systemd 254.** `systemctl whoami` came with 254 (systemctl(1)). An older one does not know the verb, so the call checks nothing and can end itself (tested with the words of the older systemctl, not with an older systemd).

### Two calls on one manager

Two calls that change something on one manager, also of two processes, run one after the other. Calls with and without `runtime` share one lock, and so do the calls for unit files and for drop-ins. The lock is the file `lock` in `/run/zukhruf-systemd` or `/run/user/<uid>/zukhruf-systemd`. The kernel frees it when its process dies. A `signal` ends the wait. The lock is not fair: of the calls that wait, any one can be the next.

Only the owner of the manager can enter this folder, so no other user can hold the lock. When it is a symlink to a folder, has another owner or lets another user in, each call that changes something rejects with `PermissionDeniedError` and names it: remove it. With a file at its place, the call rejects with the `EEXIST` of Node.js, and with a symlink that points at nothing, with `ENOENT`. Remove these too.

The lock needs the right to write there, so an install and an uninstall of a `SystemManager` reject with `PermissionDeniedError` without root, also when there is nothing to do. The lock does not hold back somebody who runs `systemctl` or writes into the folder by hand.

### What an install does not promise

- **That a oneshot service runs exactly once for each change.** After a kill or a failed call, the next install restarts each unit that is not enabled.
- **That a unit without an `[Install]` section moves to its new file.** The command that runs ends as it began, and only the commands after it come from the new file.
- **That a oneshot service has run,** when a `Condition…=` of its file was false. systemd counts that as a start that went well, so the install enables the service, and the next one does not start it.
- **That a oneshot service with only `Also=` runs after a kill and then a reboot.** Its state is always `indirect`, and the list is gone.
- **That the old service of a socket stops, when somebody wrote the new socket file by hand,** with or without a reload. After the reload, nothing names the old service, so it goes on. When it holds the address of a socket that the install changes, the install rejects with a `ProgramFailedError`, and so does the same call again. Stop the old service first.
- **That systemd takes the file of a template.** No instance has to be there, so an install of a file that systemd refuses resolves. `SystemdAnalyze.verify()` tells before.
- **That a call which ends early brings back what it stopped outside the call.** The units that a changed socket, or a unit that lost its `[Install]` section, took down stay down until the same call again starts them. An install that takes the `[Install]` section of such a unit away stops it on purpose, so the next install does not start it from the list. After an `uninstall()` they stay down.
- **That you learn of a unit outside the call that stays down.** After a changed socket, or a unit that lost its `[Install]` section, [some units do not start again](#what-an-install-does-with-a-unit-that-is-there). The install resolves and names neither the unit nor what it misses. It also takes the unit off its lists, so a later install does not start it either, also when what it needed is back. To learn of one, compare the active units before and after the install.
- **That a unit outside the call comes back which starts during the call.** After the reload, the install looks at what runs, and then stops the changed sockets with their services, and the units that lost their `[Install]` section. When a unit outside the call starts between the two, and the stop takes it down, it stays down. The install resolves and does not name the unit, and a later install does not start it either. The active units from before the install do not show it, because it was down then. More changed units make this time longer: in a probe with 30 of them in a `Requires=` chain, the stop came 2.0 to 2.7 s after the reload, and the unit was down after 1 of 3 installs (systemd 263 as root, on a busy machine).
- **That units outside the call come back that a failed start took down.** When a changed service gets its restart and fails, systemd stops what requires it. The next install starts the unit that you repaired, and not these. A unit of the call that is down and has an `[Install]` section gets a start too, but not a oneshot service that counts as run.
- **That a unit outside the call keeps its symlinks,** when `Also=` of a unit in the call names it. `systemctl disable` follows `Also=`, also in an uninstall. Enable it again.
- **That a service with a quota key installs at once.** The keys are `StateDirectoryQuota` and `StateDirectoryAccounting`, and the same for the cache and the logs. While the folder is not there, systemd answers no `show` for the service. So the install of a new one rejects with a `ProgramFailedError`, after it wrote the file. `uninstall()` then rejects with the same error, and the file stays. Make the folder, and make the call again (backlog #10663).
- **That a full disk changes nothing.** The files are written after the units are disabled (backlog #10548). When a write over a unit of the vendor fails, the file is not there, so `uninstall()` does not give that unit back. The same goes for a kill between the two. The same install repairs it, and so does `UnitFiles.preset()`. The full disk is read in the code of this package, not run.
- **That another user can read a new folder after a kill.** With a umask such as 077, a kill just after a folder was made leaves it at 0700, and the next call does not change that.

### Uninstall unit files

`uninstall()` disables and stops the units, removes what a persistent timer remembers and the failed state, then the files, and reloads the manager. Then it looks again, and stops what still runs, such as a unit that refused the first stop or that another one started. No `ExecStop=` runs in that second stop. It also ends a unit of these names that runs with no file, and removes a symlink that points at nothing. So it also cleans up after a call that was killed. A name with a symlink or a mask in the folder is left alone, and a second call resolves. But for a symlink that points at itself, the call rejects with a `ProgramFailedError`: "Refusing to operate on linked unit file". The symlink stays (zukhruf #11075). A call from inside a unit that it would stop rejects with [`CallerUnitError`](#install-from-inside-a-unit).

A template stands for its instances, but an instance with a file of its own goes on, and gets its symlinks back. When a kill comes just before that, enable it again. Drop-ins stay. The symlinks go from the folder of the call, whoever made them, and from the other folder too when it has no file, linked unit file or mask of that name. When it rejects, call it again.

**An uninstall can remove a symlink in `/run` that is somebody else's** (zukhruf #11075). The kernel follows 40 symlinks, and `uninstall()` reads a name that the kernel does not follow as no file. So on systemd 263 and 259, an uninstall from the folder that stays removes a symlink of that name in `/run` that points at itself, and a mask there that is behind 41 symlinks. A mask behind 40 stays. The other way round, with `runtime`, a symlink of that name that points at itself in the folder that stays makes the call reject, and the file in `/run` stays. An uninstall from the folder that stays also removes a symlink in `/run` that points at nothing (probed on 263 and 259). The same goes for one that leads to a file behind 41 symlinks, and for both with `runtime`, in the folder that stays (read in the code of this package, not run).

When a file replaced a unit of the vendor, `uninstall()` gives that unit back, enabled or disabled as the presets of the machine say (systemd.preset(5)). What it does not give back:

- The unit does not start again.
- A change that you made to the vendor's symlinks, such as a `disable()`, or an instance of its template that you enabled.
- On systemd 263, the symlink of a unit that the vendor enables with a symlink of its own, when a preset disables that unit. It stays disabled.
- Anything, when the call ends after the files are gone and before the preset, as with a signal. The next call finds no file, so call `UnitFiles.preset()`.

When the same name is installed in `/run` and in the folder that stays, an uninstall from one leaves the other file and its symlinks, so that unit stays enabled. But both are one unit to systemd, so it stops, and what its persistent timer remembers goes. The next install of the other file starts it again. One case differs on systemd 263: when the vendor enables a unit of that name with a symlink of its own, for the same target, an uninstall from the folder that stays also leaves the one in `/run` disabled.

On systemd 259, `uninstall()` of a `SystemManager` fails when `/etc/systemd/system` is behind more than 15 symlinks and another unit of that folder is enabled. The error has the words "Refusing to operate on linked unit file", and the file stays. No check of the package stops this.

## Install drop-ins

`installDropIns()` changes a unit of somebody else, such as one of the vendor, without its file. Both managers have it.

```ts
import { DropInFile, Service, SystemManager } from '@zukhruf/systemd';

const system = new SystemManager({ env: process.env, clock: globalThis });
await system.installDropIns([
  new DropInFile({
    manager: 'any',
    unit: 'nginx.service',
    name: '10-limits.conf',
    Service: { MemoryMax: '1G' },
  }),
]);
await new Service(system, 'nginx.service').tryRestart();
await system.uninstallDropIns([
  { unit: 'nginx.service', name: '10-limits.conf' },
]);
```

`installDropIns()` writes each `<unit>.d/<name>` whose bytes differ, and `uninstallDropIns()` removes them. Then each reloads the manager once, also when nothing changed. **Neither starts, restarts, enables or disables a unit.** An `install()` of the unit file does not restart it for a changed drop-in either. Restart it yourself: a service that runs gets its new resource limits, such as `MemoryMax`, at the reload, and the rest, such as `Environment`, at its next start.

`installedDropIns()` gives the `unit` and the `name` of each regular file in the folder that systemd would read as a drop-in, whoever wrote it. `uninstallDropIns()` takes that list. It leaves the folder, which means nothing to systemd when it is empty, and each other file in it. A name with no drop-in resolves. `uninstall()` of a unit file leaves its drop-ins.

A folder with a name such as `30-x.conf` in `<unit>.d` is no drop-in: `installedDropIns()` does not list it, and `uninstallDropIns()` leaves it. But with it there, systemctl does not enable or disable the unit. So an `install()` of that unit with an `[Install]` section and its `uninstall()` reject with a `ProgramFailedError`, such as "Failed to enable unit: File own.service: Is a directory". Remove the folder, and make the call again.

Both calls take the [lock](#two-calls-on-one-manager) of `install()`, so they wait for each other, and those of a `SystemManager` reject with `PermissionDeniedError` without root. With `runtime: true` they work in `/run`.

| `installDropIns()` rejects with                                                                      | What is on the machine                                                  |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `RangeError` for a `unit`, for a `name`, or for two drop-ins of one path                             | Nothing changed                                                         |
| `PermissionDeniedError` of the lock, or `ManagerUnavailableError` because nobody reaches the manager | No drop-in changed                                                      |
| `DropInLinkedError`, for a symlink at the place of a drop-in or of its folder                        | Nothing changed                                                         |
| `DropInShadowedError`: a folder that systemd reads first has something at that path                  | Nothing changed                                                         |
| `EEXIST` of Node.js: a file has the name of the folder                                               | No drop-in changed. Folders of the call can be there                    |
| Another error of a write, such as a full disk, or of the reload, or the reason of the signal         | Some or all drop-ins are written, and the manager can have the old ones |

After an error or a kill, the same call again finishes the work, and `uninstallDropIns()` with the same names removes it. After a kill in the middle of the reload, that is not proved.

A symlink is somebody else's: one to `/dev/null` hides a drop-in of that name in a folder that systemd reads later, and a folder that is a symlink can hold the drop-ins of other units. So an install does not write over it, `installedDropIns()` does not list it, and `uninstallDropIns()` leaves it. An empty file hides such a drop-in too. It is a regular file, so `text: ''` writes one, and an install replaces one.

What `installDropIns()` does not promise, because it asks systemd nothing:

- **That a unit reads the drop-in.** The unit can be missing, and gets the drop-in when it comes. `show(['DropInPaths'])` of the unit has the files that it read, and also a folder with a name such as `30-x.conf`, which it does not read.
- **That systemd takes the text.** A unit that it then refuses goes on running, and its next start rejects with `UnitRefusedError`. `SystemdAnalyze.verify()` tells before.
- **That an `Install` in a drop-in makes a symlink.** Call `enable()` of `UnitFiles`. An `install()` of the unit file does not see it. The symlink stays when the drop-in goes, until `disable()`.
- **That another user can read a new folder after a kill.** Its mode is 0755 whatever your umask. With a umask such as 077, a kill just after the folder was made leaves it at 0700, and the next call does not change that. `systemctl cat` of another user then fails.

The name of a drop-in can have 214 bytes (zukhruf #10501), and its unit 253 characters, because the name of the folder ends in `.d`. A longer one rejects with `ENAMETOOLONG`.

## Write unit files into a machine that does not run

`UnitFileTree` is a folder that is, or will be, the root of a system, such as one that you build. `systemctl --root=` works on it with no manager. It has the calls of a local manager for unit files and drop-ins, and `UnitFiles` takes it.

```ts
import { UnitFileTree, UnitFiles } from '@zukhruf/systemd';

const options = { env: process.env, clock: globalThis };
const tree = new UnitFileTree(['--system', '--root=/srv/tree'], options);
await tree.install([service, timer]); // starts nothing

const files = new UnitFiles(tree);
await files.mask(['apt-daily.timer']);
console.log(await tree.folder());
console.log(await tree.installed());
console.log(await files.state('com.example.report.timer'));
console.log(await files.state('apt-daily.timer'));

// For each user of this machine
await new UnitFileTree(['--global'], options).install([service, timer]);
```

Output, for an empty folder `/srv/tree`:

```
/srv/tree/etc/systemd/system
[ 'com.example.report.service', 'com.example.report.timer' ]
enabled
masked
```

| Options                         | The unit files                                                          |
| ------------------------------- | ----------------------------------------------------------------------- |
| `['--system', '--root=<path>']` | Of the system in the folder: `<path>/etc/systemd/system`                |
| `['--global', '--root=<path>']` | For each user of that system: `<path>/etc/systemd/user`                 |
| `['--global']`                  | For each user of this machine: `/etc/systemd/user`. A change needs root |

`install()` writes each file whose bytes differ, and enables each unit that has an `[Install]` section. Nothing starts, and nothing is reloaded: a user manager that runs reads a `--global` change after a reload or at the next login. A changed unit first loses the symlinks of its old section, and so does a unit of the vendor that the file replaces. The file of a template is only written: `UnitFiles.enable(['worker@one.service'])` enables an instance, and a later install gives each enabled instance the symlinks of the new section.

`uninstall()` disables the units and removes their files. It also removes the symlinks in the other folder, the one in `/run` or in `/etc`, unless that folder has a file, a mask or a symlink to a file of the same name. Drop-ins stay. When a file replaced a unit of the vendor, that unit is enabled or disabled again as the presets of the tree say (systemd.preset(5)).

- **Make one call at a time.** No manager owns a tree, so no lock holds back a second call.
- **When a call fails or is killed, make it again.** It is not rolled back.
- **An install that rejects can leave a changed unit disabled,** with its old file, also when the error names another unit. The next install that resolves enables it (zukhruf #10548).
- **A mask, a symlink and a file that systemd reads first reject an install before anything changes,** with the errors of a local manager. The package reads a symlink as the tree does, so a mask is a symlink to the `/dev/null` of the tree, or an empty file.
- **An uninstall can remove a symlink in `/run` that is somebody else's** (zukhruf #11075). `uninstall()` reads a symlink that points at itself, and one behind more than 40 symlinks, as no file. So an uninstall from `/etc` removes a symlink of that name in `/run` that points at itself. On systemd 259 it also removes a mask there that is behind 41 symlinks. On 263 that mask stays, but the call rejects once with "is masked", and a second call resolves. A symlink that points at nothing, and one to a file behind 41 symlinks, are removed on both versions. With `runtime: true`, so are such symlinks in `/etc`.
- **With `runtime: true`, an uninstall beside a mask in `/etc` leaves a symlink in `/run`.** When `/etc` of the tree has a mask of the name, the call resolves and the mask stays. But `systemctl` ignores a masked unit, so the symlink of the old `[Install]` section, such as `timers.target.wants/a.service`, stays in `/run` and points at nothing (probed on 263 and 259).
- **The root has to be there.** An install into a path that does not exist rejects with `ENOENT`, so a misspelled path does not become a tree. `installed()` gives `[]` for it. Give a root with no `..`, because `enable` can fail with one.
- **Nobody checks that the units load.** `SystemdAnalyze.verify()` asks about the files on this machine.
- `addWants()` and `setDefaultTarget()` need the target to be in the tree.
- With `runtime: true` the files go to `/run` of the tree, which a boot empties.
- Each folder that a call makes has mode 0755, whatever your umask. A folder that was there keeps its mode. With a umask such as 077, a kill just after the folders were made can leave them at 0700.
- In a tree of another user, a file that you may not write and a folder that you may not read are a `PermissionDeniedError`. A changed or removed unit with symlinks is a `ProgramFailedError`, because `systemctl` takes the symlinks away first.
- The name of a unit can have 214 characters here too (zukhruf #10501). A longer one rejects with `ENAMETOOLONG`.

Three limits are systemd's own, and a `SystemManager` has them too:

- **A symlink that points at itself makes the uninstall of each other unit in its folder reject:** "Refusing to operate on linked unit file". In a tree, the file of the unit stays, but `systemctl` has removed its symlink. Remove the symlink that points at itself, and make the same call again.
- **After an uninstall, systemd 263 can leave a mask in `/run`,** such as `timers.target.wants/a.service`, when the vendor ships the symlink in that `.wants` folder itself. The `disable` in the other folder makes it.
- **A unit that has an `[Install]` section, and an alias in the folder `system.control`, does not install.** The file is written, and then `enable` rejects: "Refusing to operate on linked unit file". `uninstall()` removes the file and rejects with the same words. A unit without the section installs.

**What a boot does with a tree:** it starts the units that are enabled in it, as if somebody had enabled them there. In a container, a tree with the root `/` was installed, and after a restart its enabled units were `active`, on 263 and 259. A boot from a disk image that was mounted and changed is not proved.

### A tree cannot lead out of itself

Each call that reads or writes files, also through `UnitFiles`, first follows the symlinks of the folders where `systemctl --root=` looks for units. systemctl changes files in a written folder, and only reads a read folder. The call rejects with a `RangeError` for these:

| Folder, below the root                                                                                                                                            | `RangeError`                                                                                                                                                                                                 | Right                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| A written folder: `system` and `system.control` in `etc/systemd` and `run/systemd`, and `run/systemd/transient`; for `--global`, `user` in both                   | An absolute symlink, one that leaves the tree, a circle, a folder behind more than 15 symlinks, one that points at nothing, and a `*.wants`, `*.requires` or `*.upholds` in it that is a symlink of any kind | A relative symlink that stays in the tree                                                          |
| A read folder: such as `usr/lib/systemd/system`, `usr/local/lib/systemd/system` and the folders of the generators; for `--global`, such as `usr/lib/systemd/user` | An absolute symlink, one that leaves the tree, a circle, and a folder behind more than 15 symlinks                                                                                                           | A relative symlink that stays in the tree, one that points at nothing, and a `*.wants` that is one |

The reason is that `systemctl` says nothing. Behind an absolute symlink, both versions read the folder on the machine that runs: `enable` made a symlink in the tree to a unit that only the machine had. systemd 259 also writes there: `install()`, `mask`, `enable`, `set-default` and `revert` changed the machine, each with exit code 0. systemd 263 writes from the root of the tree, but its `revert` still deleted drop-ins on the machine that runs, with exit code 0. So the check comes before the call, and it is the same for both versions. With the root `/`, and for `--global` with no root, an absolute symlink is right.

15 is not safe for each tree on systemd 263. With targets of 7 names, `uninstall()` beside an enabled unit failed there from 10 symlinks. The error is a `ProgramFailedError` with the words of `systemctl`.

### Change a disk image

`DiskImage` is a file with one file system or with a GPT partition table: `systemctl --image=`. Only `UnitFiles` works on it, because its files are not on this machine.

```ts
import { DiskImage, UnitFiles } from '@zukhruf/systemd';

const disk = new DiskImage('/srv/machine.raw', {
  env: process.env,
  clock: globalThis,
  policy: 'root=unprotected+absent', // systemd.image-policy(7)
});
await new UnitFiles(disk).enable(['com.example.report.timer']);
```

- It needs root, a loop device and an `os-release` in the image. Without root or a loop device, the error is a `ProgramFailedError`, "Failed to set up loopback device".
- In an image that is read-only, `enable` says that the unit "does not exist".
- To put unit files into an image, mount it and use a `UnitFileTree`.
- The test proves the arguments. It runs on no image, because a container has no loop device. The verbs worked in the virtual machine, on a bare ext4 image and on one with a GPT.

A verb that needs a manager, such as `start`, `show` or `cat`, rejects on a tree and on an image: "cannot be used with --root= or --image=".

## Enable, mask and list unit files

`UnitFiles` changes and reads the symlinks between unit files. It takes each place with a `systemctl()`: a `Manager`, a `UnitFileTree` or a `DiskImage`.

```ts
import { UnitFiles } from '@zukhruf/systemd';

const files = new UnitFiles(manager);
await files.enable(['com.example.report.timer']); // starts with its target, not now
await files.state('com.example.report.timer'); // enabled
await files.list(['com.example.*']);
```

- No call starts or stops a unit.
- `state()` gives the word of `is-enabled`, and `undefined` for a file that is not there. `disabled`, `masked`, `linked` and `transient` are answers, though systemctl exits with 1 for them.
- `bad` comes from `list()` only: systemd could not read the state. `state()` rejects with a `ProgramFailedError` for such a file, as for a symlink loop or a file that does not parse. For a symlink to a file that is not there, it gives `undefined`.
- `preset` in `list()` is `undefined` for the states `static`, `alias`, `generated` and `transient`.
- `enable()` of a unit with no `[Install]` section resolves and does nothing. Its state is `static`.
- `disable()` removes the symlinks of `/etc` or `~/.config` only. What `enable()` made with `runtime` needs `disable()` with `runtime`. `mask()` and `unmask()` pair in the same way.
- `mask()` rejects while a file of that name is in the folder, also with `force`. With `runtime` it resolves then, and the unit still starts.
- A symlink that the vendor ships stays after `disable()`: systemd 263 masks it, and 259 does nothing.
- When `reenable()` rejects, the units of the call can be disabled.
- `disable()` and `preset()` resolve when one name of the call changed something or is masked, also when another name has no file, and nothing says so. Give one name in each call to know. `preset()` with `only: 'disable'` rejects for a mask.
- `link()` over a mask rejects with a `UnitMaskedError`, and replaces the mask with `force`. When the call fails for another reason and the name is masked, the error names the mask too, and `stderr` says what stopped the call. A mask that the vendor ships counts there, though it does not stop a `link()`.
- `revert()` of a unit that no vendor ships removes its drop-ins only. Its file stays, and so does its mask, which `unmask()` removes.
- `revert()` also removes what `setProperties()` wrote. Those values outlive `uninstall()`, and a later install of the same name has the old limits again.
- `addWants()` and `addRequires()` make symlinks to units in the `.wants` or the `.requires` folder of a target. The units need no `[Install]` section for it.
- `defaultTarget()` gives the target that a boot starts.
- `setDefaultTarget()` writes the symlink in `/etc` or `~/.config` and replaces the old one. It takes no `runtime` and no `force`, because systemctl ignores both there. It rejects when `default.target` is a file and not a symlink.
- `presetAll()` rejects when it changed nothing and skipped a unit, or when one file stops it, such as a symlink loop. `stderr` names the first unit that it skipped, which can be a transient one and not the cause.
- One symlink loop in the folder makes `disable()`, `reenable()` and `unmask()` of other units reject: "Refusing to operate on linked unit file".
- A name is not a pattern, except in `list()`. `mask(['a*.service'])` masks a unit named `a\x2a.service`.

## Ask systemd-analyze

`SystemdAnalyze` runs the program `systemd-analyze`. It takes no `Manager`.

```ts
import { SystemdAnalyze } from '@zukhruf/systemd';

const analyze = new SystemdAnalyze({ env: process.env, clock: globalThis });
const daily = await analyze.calendar('daily');
daily.normalized; // *-*-* 00:00:00
await analyze.elapses(daily, Temporal.Now.instant(), 2); // the next two days
await analyze.verify('--user', { units: [service, timer] }); // what systemd prints about them: [] when nothing
await analyze.exitStatus(203); // { name: 'EXEC', status: 203, class: 'systemd' }
await analyze.systemCalls('@reboot'); // ['kexec_file_load', 'kexec_load', 'reboot']
await analyze.conditions({ ConditionPathExists: ['/etc/nixos'] }); // false on another system
await analyze.unitPaths('--user'); // each folder that can hold a unit file
const { ids, aliases } = await analyze.unitFiles('--system');
ids.get('user@.service'); // { kind: 'file', path: '/usr/lib/systemd/system/user@.service' }
aliases.get('systemd-logind.service'); // ['systemd-logind.service', 'dbus-org.freedesktop.login1.service']
```

- `startup()` and `fileDescriptors()` ask a running manager, and reject with `ManagerUnavailableError` when it is not there. The other calls need none.
- `startup()` rejects while the manager still starts. Its times count from the start of the manager. For the system manager of a machine that is no container, they count from the start of the kernel.
- `fileDescriptors()` rejects for a service that is not loaded or that has no `FileDescriptorStoreMax=`. A store with nothing in it gives `[]`.
- `conditions()` rejects when it gets no condition and no assert, or one that is newer than this systemd: 259 does not know `ConditionFraction`, `ConditionMachineTag` and `ConditionPathIsSocket`. The `stderr` of the error names the key and its value. A condition that systemd knows and cannot evaluate gives `false`, and no error. A condition on a user, such as `ConditionUser`, is about the user of this process.
- `calendar()`, `timespan()` and `timestamp()` reject with `InvalidExpressionError` for a text that systemd refuses. A time zone in the text must be on this machine: one with no `tzdata` refuses `Asia/Amman`.
- `elapses()` gives whole seconds, because systemd prints no more: `*:*:0/0.25` gives the same second four times.
- `verify()` takes in `units` what systemd loads: a file, or the name of a unit that the machine has, such as `'sshd.service'`. Each drop-in of `dropIns` needs a unit there that reads it: `user-1000.slice` for one of `user-.slice`, and any service for one of `service`.
- `install()` does not call `verify()`. systemd also reports a program that is not there yet, and an installer can write the unit first, so you decide.
- `verify()` is for your own files, and no judge of a text that you do not trust: a message quotes values of the files, and a value with `\n` in it can look like a line of systemd. Show messages as text, and do not act on their words.
- `[]` means: systemd loaded each unit of `units`, read each file of the call, and printed nothing at its default level. It does not mean that the unit starts, that a condition holds, or that the manager obeys each key: `--user` says nothing about a key that only the system manager obeys. Nor does it say anything about a unit whose own files, or a drop-in of the machine for it, set `LogLevelMax=` below `warning`: that hides its messages from `verify()`, as it hides them from the journal, so verify such a unit without that key.
- A list that is not empty does not mean that your files are wrong. It has each line that systemd printed, also about units of the machine, and a program that is not there yet is one. To judge only your files, take `about === 'file'`, and `about === 'unit'` with a name that you know. Do not drop `'nothing'` without a look: a refusal is there, such as "Unit a.service not found."
- An alias comes back under its real name, and `a@.service` as `a@test_instance.service`.
- `verify()` runs no generator, so a unit that a generator makes, such as the mount of a line in `/etc/fstab`, is "not found". So is `init.scope`.
- `verify()` rejects with a `RangeError` for what systemd loses and says nothing about: two files with one path, a drop-in that no unit of `units` reads, one of two drop-ins with one file name for one unit, and a template `m@.service` when `m@test_instance.service` has a file of its own. When systemd refuses a unit, the list says so, and an unread file shows in the next call. A name with a `:` or a `/`, such as `w@a:b.service` or `x/a.service`, is a `RangeError` too, because `systemd-analyze` reads another unit there. So is one with an escaped newline, `\x0a`. For `--user` it needs `XDG_RUNTIME_DIR`, and rejects without it.
- `verify()` and `security()` write their files in `/tmp` and not in `TMPDIR`, because `systemd-analyze` splits a path at each `:`. They remove them at the end. `systemd-analyze` makes two folders of its own there, `systemd-analyze-*` and `systemd-temporary-*`, and leaves them when an abort ends it.
- `security()` takes the file of a service, or of a template of one. It runs the program twice, because its JSON has no exposure of the whole service. A check is `exposed`, with a number, `safe`, or `not-applicable`. For a file that systemd refuses, `verify()` gives the reason.
- `unitPaths()` gives the folders of this environment. To find them, `systemd-analyze` gets six more variables of `env` than `systemctl`: `SYSTEMD_UNIT_PATH`, `HOME`, `XDG_CONFIG_HOME`, `XDG_CONFIG_DIRS`, `XDG_DATA_HOME` and `XDG_DATA_DIRS`. `verify()` looks for units in its own files first, and then in the same folders. A running manager can have others: ask its `UnitPath`.
- `unitFiles()` gives the names in those folders, as two maps. `ids` has each name with its file, or with the next name when it is an alias. `aliases` has each unit that has a file, with each name that leads to it. A template is there too. For a mask and for a linked unit file, the path is that of the symlink. A mask, a loop of symlinks and a symlink to nothing are in `ids` only. systemd leaves out a symlink that it refuses, such as one from a socket to a service. The order has no meaning. `UnitFiles.list()` gives the states.
- `catConfig()` resolves for a file that is not there. The text is then a comment that says so.
- `systemCalls()` gives the system calls of a set, and `fileSystems()` the file systems of one: `fileSystems('@temporary')` is `['ramfs', 'tmpfs']`. A member can be a set too, such as `@aio`. Both reject for a set that systemd does not know.
- `exitStatus()` gives `-` as the name and the class of a code that systemd has no name for.

## Start, stop and read one unit

```ts
import { Service, Timer } from '@zukhruf/systemd';

const sync = new Service(manager, 'com.example.sync.service');
await sync.restart();
const state = await sync.state();
if (state.loadState === 'loaded') console.log(state.subState, state.mainPid);

const nightly = await new Timer(manager, 'com.example.nightly.timer').state();
if (nightly.loadState === 'loaded')
  console.log(nightly.nextElapse.calendar, nightly.lastTrigger);
```

A handle holds a manager and a name, and no state: each call asks systemd. Each unit type has its class: `Service`, `Socket`, `Mount`, `Swap`, `Automount`, `Target`, `PathUnit`, `Timer`, `Slice`, `Scope` and `Device`. The class has only the verbs that its type takes, and its `state()` has what only that type has. `Unit` is for a type that the caller does not know. Its `restart()` and `reloadOrRestart()` do not compile for the name of a scope, because systemd restarts none. The constructor throws a `RangeError` for a name that systemd does not take, and for the name of a template: a template is a file, and only its instances are units.

- `state()` of a unit that is `not-found`, `masked`, `bad-setting` or `error` has an `activeState`, and for the last two a `loadError`. Such a unit can still be `active`, when its file went away, was masked or broke after the start. `stop()` and `kill()` work on it. When one of them fails there, the error is a `ProgramFailedError`: `stop()`, `kill()`, `resetFailed()` and the log calls give a `UnitNotFoundError` only for a unit that is not there and does not run, and never a `UnitMaskedError` or a `UnitRefusedError`. systemd refuses `freeze()` and `thaw()` for such a unit, and the error names the reason, as for `start()`.
- `unitFileState` is the state of the file when the manager first read it after its last reload. `UnitFiles.state()` gives the one of now. The manager can have loaded an older file: the state is `masked` for one that somebody masked since, and `bad` for one that is gone or that systemd cannot read.
- `reloadOrRestart()` reloads a unit that has a reload, and restarts another one. It starts a unit that does not run (systemctl(1)). `tryReloadOrRestart()` does the same and leaves a unit that does not run alone, as `tryRestart()` does.
- `related('TriggeredBy')` gives the names of the units on the other side of a relation, and `[]` when there is none. `References`, `ReferencedBy` and `InSlice` do not compile, because `systemctl show` prints none of them.
- `logLevel()` and `logTarget()` of a `Service` read how much that service logs and where to, and `setLogLevel()` and `setLogTarget()` change it. The service needs a `BusName` and has to implement org.freedesktop.LogControl1(5), as `systemd-logind.service` does. One with no `BusName` rejects with a `ProgramFailedError`.
- `lastExit` is about the last start, and a new start clears it. Its `signal` is systemd's name, and a realtime signal counts from `RTMIN`: after `kill('RTMAX-1')` it is `RTMIN+29`. Signals 32 and 33 have no name, so it is the number.
- `show()` gives `''` for an empty list, and also for a name that this systemd does not know: systemctl prints no line for either. For a text with a newline, such as the `Where` of a mount, systemctl prints `[unprintable]`. `what` and `where` in the `state()` of a `Mount`, `what` of a `Swap` and `where` of an `Automount` are then `undefined`. A command of more than one line keeps its newlines. A line in it that begins with `<name>=`, for a name in the call, is read as that property, so ask for one name in each call when a value can have such a line.
- `start()` of a `Type=oneshot` service resolves when its program ended. A unit whose condition does not hold counts as started, and nothing ran. `noBlock: true` resolves when the job is in the queue, and `wait: true` when the unit has stopped again. A signal ends the wait, and the job goes on.
- Each verb takes the job modes that systemd takes for it: `triggering` is for `stop()` only, `isolate` and `restart-dependencies` for `start()` only, and `isolate()` takes none.
- **A rejection of `isolate()` does not mean that nothing stopped.** For a scope that failed and for a device that is not there, both with `AllowIsolate=yes`, `systemctl isolate` exited with 1, and another service that ran was `inactive` after it. For a scope that ran without `AllowIsolate=yes`, systemd refused the call, and the other service ran on. A probe showed each once in the user manager and once in the system manager, on 263 and 259.
- `wait()` needs systemd 263. It resolves however the unit ended. It can reject when the manager unloads the unit during the wait, as for a user who waits on a unit of the system manager.
- `resetFailed()` rejects for a stopped unit that systemd does not have in memory, because there is nothing to reset. `clean()` and `Timer.cleanState()` reject when there is nothing to remove.
- `kill()` takes a `value` only with a realtime signal in words, `RTMIN+0` to `RTMIN+30` and `RTMAX-0` to `RTMAX-30`: systemd refuses it for another signal. It takes none for a `cgroup`, because systemd then sends nothing. With `whom: 'all'` too, only the main and the control process get it.
- Only a service has a main process, so `whom: 'main'` compiles for a `Service` only. A `Socket`, a `Mount` and a `Swap` have a control process, and a `Slice` and a `Scope` have neither, so these two take no `value`. A `subgroup` is for a `Service` or a `Scope` with `Delegate=`.
- `Slice.kill()` signals each process in the slice, and the slice stays active: with `wait` it resolves only when somebody stops the slice.
- `nextElapse` has two clocks. `calendar` is an instant, and `monotonic` the reading of CLOCK_MONOTONIC on the machine of the manager. Both are `undefined` also while the unit of the timer runs.
- `lastTrigger` of a timer with `Persistent=true` can be the time of its first start, though it never started its unit.
- `bind()` and `mountImage()` work on a service of a system manager with a mount namespace of its own, such as `PrivateMounts=` gives. They last until the service stops or restarts. A folder that `mkdir` made in `/run` stays on the machine. When the source or the folder is missing, systemd names no cause. `readOnly` of `mountImage()` passes the mount option `ro`, because systemctl ignores `--read-only` there; that is not proved for an image with a GPT. Both worked in the virtual machine; the tests prove only the arguments that systemctl gets, the refusal for a service with no mount namespace, and that an aborted signal ends the call.
- `Socket.state()` gives each address as systemd prints it. The path of a Unix socket has C escapes: `ü` is `\303\274`. `connections` counts for a socket with `Accept=yes`. A socket whose service runs already does not start, and stays `inactive`.
- `what` of a mount is the real device while it is mounted, and the text of the file when it is not. `result` is about the last start or stop, so a mount that is active can have `exit-code`, from a `stop()` that found it busy. A `reload()` that fails rejects and does not change `result`.
- After a `start()` that rejected, the state can look clean: a mount whose device never came is `inactive` with `success`, and so is an automount whose mount was active already. Only the rejection tells.
- Nothing starts a `Scope` by its name, so it has no `start()`. After its last process it is `not-found`, unless it failed.
- `Device` has no `start()` and no `stop()`, because each waits for the hardware. It reads, and its `setProperties()` changes only `Description` and `Markers`. systemd says `loaded` for each name; `sysfsPath` is `undefined` when the device is not there.
- The tests run in a container, where no mount, automount or swap can start and systemd sees no device. Those worked in the virtual machine.
- **systemd answers no `show` for a service with a quota key until its folder is there.** With `StateDirectoryQuota` or `StateDirectoryAccounting`, and the same for the cache and the logs, `systemctl show` of 263 and 259 says "Failed to get properties: No such file or directory". So `state()` and `show()` reject with a `ProgramFailedError`. Start the unit once, or make the folder first (backlog #10663).
- `cat()` reads the files of this machine, so it compiles only for a `Manager` of `['--user']` or `['--system']`. systemctl refuses each transport: "Cannot remotely cat units."

## Change the limits of a unit that runs

`setProperties()` of a handle runs `systemctl set-property`. The unit has the new values at once, and at its next starts. Each unit type takes `Description` and `Markers`. A `Service`, a `Socket`, a `Mount`, a `Slice` and a `Scope` also take limits. For another type write a limit where it belongs: that of a swap in its unit file, that of a timer or a path in the unit that it starts, and that of an automount in its mount. `Unit` takes `Description` and `Markers` only, whatever its name: for a limit use the handle of the type. On a handle that takes no limits, a limit that a variable of a wider type brings along is a `RangeError`. On a handle with limits, such a variable can bring along a key that the section of the type has and `setProperties()` does not take, such as `RestrictNetworkInterfaces` for a `Slice`: then systemctl refuses the call, and `stderr` of the error names the key ("Unknown assignment: RestrictNetworkInterfaces=eth0"). Any other key that the section does not have, such as `After`, is a `RangeError` here too.

```ts
await sync.setProperties({ MemoryMax: '2G', CPUWeight: 50 });
await sync.setProperties({ MemoryMax: { reset: true } }, { runtime: true });
```

- With `runtime` the change is gone after a reboot. Without it the change stays, also after an uninstall of the unit: `UnitFiles.revert()` removes it.
- The keys are those that systemd changes while a unit runs: `Description`, `Markers` and, for a type with limits, most keys of [systemd.resource-control(5)](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html). The others do not compile. `RestrictNetworkInterfaces` is for a service, a socket and a mount, and the `ManagedOOM…` keys but `ManagedOOMPreference`, and `OOMRules`, are for a service, a slice and a scope. systemd 259 refuses `CPUSetPartition`, `BindNetworkInterface`, `OOMRules`, and the markers `needs-start` and `needs-stop`.
- A list adds to the list of the unit. `{ reset: true, then: […] }` replaces it. `reset` does not compile for a key that systemd cannot reset, such as `IOAccounting` and `DevicePolicy`. A reset of `TasksMax` gives `infinity`, and not `DefaultTasksMax`. One of `MemoryLow` and `MemoryMin` gives 0.
- A percentage of a `Memory…` key or of `TasksMax` does not compile here, because after a reload it would come back in place of a later number. Write it in a `DropInFile`.
- `IPAccounting` and `NFTSet` compile only for a unit of a `--system` manager. An `NFTSet` takes one set, because systemd keeps only the last one.
- When systemd refuses one value, the call rejects and changes nothing.
- A value is a `RangeError` when a reload of the manager would change it: see the table in [Run a program as a unit with no file](#run-a-program-as-a-unit-with-no-file).

**A later call does not always win after a reload.** systemd keeps the values in drop-ins and reads them again:

- after a call without `runtime`, the value of a later call with it holds only until the reload;
- a drop-in of your own with a name after `50-`, such as `90-limits.conf`, wins at the reload;
- after a `systemctl set-property` of somebody else with `MemoryMax=50%`, a later `64M` holds only until the reload, and then the 50% is back. The same goes for the other `Memory…` keys and for `TasksMax`. `UnitFiles.revert()` removes the percentage.

## Run a program as a unit with no file

`SystemdRun` runs the program `systemd-run`. The manager makes the unit, and forgets it when it ends.

```ts
import { Command } from '@zukhruf/process';
import { SystemdRun } from '@zukhruf/systemd';

const options = { env: process.env, clock: globalThis };
const run = new SystemdRun(['--user'], options);
const once = {
  name: 'com.example.once.service',
  Service: { ExecStart: ['/home/me/bin/import', '100%'], MemoryMax: '2G' },
} as const;
await run.service(once); // now
const later = { ...once, name: 'com.example.later.service' } as const;
await run.trigger({ Timer: { OnActiveSec: ['1h'] } }, later); // in an hour
await run.trigger({ Path: { PathExists: ['/run/go'] } }, 'report.service'); // a unit that is there

const [program, ...args] = run.command(
  {
    name: 'com.example.build.scope',
    Scope: { MemoryMax: '4G' },
    run: ['/home/me/bin/build'],
  },
  'scope',
);
const { exitCode } = await new Command(program, args, options).run(); // the code of the program
```

- Each word of `ExecStart` and `run` is literal: systemd replaces no `%h` and no `$HOME` in it. A `%` in each other key is literal too, and `specified` does not compile.
- `service()` resolves when the start job is done. For `Type=oneshot` that is when the program ended. A service whose condition does not hold counts as started, and nothing ran.
- `trigger()` takes one of `Timer`, `Path` and `Socket`, and makes a unit with the name of the service: `once.timer` for `once.service`. `UnitNotFoundError`, `UnitMaskedError` and `UnitRefusedError` are about the unit that it starts, and come only when the job of the trigger failed. `Accept: true` does not compile for a socket: it needs a template, and a transient service is none.
- The service of a `trigger()` can have `RefuseManualStart: true`: in a probe on 263 and 259 its timer started it, and systemd refused `systemctl start`. For `service()` and `command()` the key does not compile, because systemd refuses that start.
- A name that is in use rejects. A unit that failed keeps its name until `resetFailed()`, unless its `CollectMode` is `inactive-or-failed`.
- The job mode `triggering` does not compile: systemd takes it for a stop only.
- `GuessMainPID` compiles only with `Type: 'forking'`, and `ReloadSignal` only with `Type: 'notify-reload'`, as in a `ServiceFile`.
- An older systemd refuses a key that it does not know, such as `LUOSession` on 259. 259 also refuses `JobTimeoutSec`, and `RestrictAddressFamilies: 'none'`.
- The keys are arguments of `systemd-run`, so other users of the machine can read a value of `Environment` or `SetCredential` while it runs.

`command()` starts nothing: it gives the command, and the caller starts it. The second argument says how the unit is tied to that command. A pair that systemd refuses, or where it replaces a key without a word, does not compile. A definition with `as const` keeps the type that shows this.

| Tie          | For       | What it does                                                              | Not over                                 | Does not compile with                                 |
| ------------ | --------- | ------------------------------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------- |
| `'wait'`     | A service | The command ends when the unit does, and has no stream of it              |                                          |                                                       |
| `'pipes'`    | A service | The streams of the command are those of the program                       | `--host=`                                | `StandardInput`, `StandardOutput` and `StandardError` |
| `'terminal'` | A service | The program gets a terminal                                               | `--host=`                                | The same three, and `TTYPath`                         |
| `'scope'`    | A scope   | The program is a child of the command, and the manager puts it in a scope | `--host=`, `--machine=` and `--capsule=` |                                                       |

- **With `terminal` and `scope` the unit ends with the command. With `wait` and `pipes` it does not:** after an abort or a timeout the service still runs and keeps its name. Call `stop()` of its `Service`. With `pipes`, do that before you wait for the end of the command, because the service holds the streams.
- With `wait` and `pipes` the exit code is 0 for a service whose condition does not hold, and 255 for a program that a signal ended. `state().lastExit` of the `Service` names the signal while the manager has the unit.
- `systemd-run` writes lines of its own to stderr.

`systemd-run` reads the text of a key by other rules than a unit file. The package writes the text that gives the same value. What it cannot write is a `RangeError` that names the key and does not hold the value:

| Value                                                                                                                                           | What systemd-run does with it                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Each value that [a unit file cannot hold](#write-a-value-of-a-unit-file)                                                                        | systemd keeps the unit in a file of its own                                |
| A `:`, a quote or a `\` in `ConfigurationDirectory`, and its `readOnly`                                                                         | 259 takes each as a part of the name of the folder                         |
| A space in a device of `IODeviceWeight`, `IOReadBandwidthMax` and the keys like them                                                            | It reads the rest of the path as a part of the value                       |
| A wrong name in `RestrictNetworkInterfaces`                                                                                                     | It drops the name and says nothing                                         |
| A limit of `0`, or one below one byte such as `'0.0001K'`, in `IOReadBandwidthMax`, `IOWriteBandwidthMax`, `IOReadIOPSMax` and `IOWriteIOPSMax` | It takes it as 0 with no message, and the next reload takes the limit away |

`systemd-run` refuses some values that a unit file can hold, and the call rejects with a `ProgramFailedError`: a `DeviceAllow` with a space, an `ExecSearchPath` with a `:`, and an `OOMRules` or a `LUOSession` with a quote or a `\`.

**A value that would change at a reload of the manager is a `RangeError` too.** This is a limit of systemd itself: it keeps a transient unit in a file that it writes itself, and reads that file again at each `daemon-reload`. 263 and 259 write some values in a way that they do not read back, and say nothing: `BindPaths: ['/my data']` became `/my`. A `systemd-run` that somebody else calls loses such a value. The same holds for [`setProperties()`](#change-the-limits-of-a-unit-that-runs).

| Key                                                                            | What is refused                                                                                                                                                                                           |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RequiresMountsFor`, `WantsMountsFor`, `Documentation`                         | A space, a tab, a quote or a `\`, and a `%` before a letter, a digit or a `%`. `Documentation` takes a `\` that is not at the end                                                                         |
| `BindPaths`, `BindReadOnlyPaths`                                               | A space, a tab, a `'`, a `:` or a `\`                                                                                                                                                                     |
| `ReadWritePaths` and the keys like it, `ExecPaths`, `ExtensionDirectories`     | A `"` or a `\`                                                                                                                                                                                            |
| `TemporaryFileSystem`                                                          | A space, a tab or a quote, and in the options also a `%` or a `\`                                                                                                                                         |
| `Symlinks`                                                                     | A space, a tab, a quote or a `\`                                                                                                                                                                          |
| `ExecSearchPath`, `NFTSet`, `RestrictNetworkInterfaces`, `RestrictFileSystems` | A `\`, and in an `ExecSearchPath` a `:` at the end of a path                                                                                                                                              |
| `SupplementaryGroups`, `LogExtraFields`, `OOMRules`                            | A space, for `LogExtraFields` in the value, and in `SupplementaryGroups` also a `\`                                                                                                                       |
| `DeviceAllow`, `IODeviceWeight`, `IOReadBandwidthMax` and the keys like them   | A tab, a quote or a `\`, and a `%` before a letter, a digit or a `%`                                                                                                                                      |
| `PIDFile`, `BPFProgram`, `IPIngressFilterPath`, `IPEgressFilterPath`           | A `%` before a letter, a digit or a `%`                                                                                                                                                                   |
| `RootHash`, `RootHashSignature`, `TCPCongestion`                               | Each `%`                                                                                                                                                                                                  |
| `OpenFile`                                                                     | Each `%`, a `\` in the name, and, with no `mode` and no `graceful`, a space at the end of the name, or of the path when there is no name                                                                  |
| `ImportCredential`, `SetCredential`                                            | For the first a `%` in the new name. For the second a value that is empty or has a space at the end                                                                                                       |
| `ExecStartPre` and each other command but `ExecStart`                          | A `$` and a variable. A program whose path has a quote, a `\`, a `*`, a `?`, a `[` or a control character, is `/`, or ends in `/..`. In a script also a `%`, and a `-`, `+`, `:`, `!` or `@` at the start |
| `StateDirectory` and the keys like it                                          | With no `symlink`: a newline, a carriage return, a `:` or a `\`, and `readOnly`. With a `symlink`: a space or a `'`. 263 reads each back                                                                  |
| `ConfigurationDirectory`                                                       | A newline or a carriage return. 263 reads it back                                                                                                                                                         |
| `StateDirectoryQuota`, `CacheDirectoryQuota`, `LogsDirectoryQuota`             | A percentage with a fraction that is not 0, such as `5.5%`: systemd rounds it up                                                                                                                          |
| `SELinuxContext`                                                               | A `-` at the start                                                                                                                                                                                        |
| `RestrictNamespaces`, `DelegateNamespaces`                                     | `true` for the first, and a `deny` with every namespace: the restriction would be gone. `false` for the second: it would be "not set"                                                                     |

Seven keys do not compile in a transient unit, because a reload loses their values on 263, on 259 or on both. When a value of a wider type hides one of them from the compiler, the call is a `RangeError` that names the key, and `systemd-run` does not start:

- `SetCredentialEncrypted` and `MemoryPressureThresholdSec`: 263 and 259 lose the value.
- `CPUPressureThresholdSec` and `IOPressureThresholdSec`: 263 loses the value, and 259 does not know the key.
- `ExtensionImages`, `MountImages` and `RootImageOptions`: 259 loses the value. 263 kept some values, such as the path `/etc/a`, and lost others: an `ExtensionImages` of `/a b` became `/a`, and a `MountImages` with the source `/x y.raw` and a `RootImageOptions` with a quote were gone.

A `NUMAPolicy` that is not `'preferred'` with a `NUMAMask` does not compile either, because a reload loses the value. In one probe on 263 and on 259, `bind` and `interleave` with a `NUMAMask` became `preferred`, and `preferred`, `default`, `local` and `bind` without one were gone. When a value of a wider type hides such a `NUMAPolicy`, the call is a `RangeError` too, and `systemd-run` does not start.

For such a value, install a `ServiceFile`.

## Mount a folder with no file

`SystemdMount` runs the program `systemd-mount`. The manager makes the mount, and names it after the folder: `/mnt/data` is `mnt-data.mount`.

```ts
import { SystemdMount } from '@zukhruf/systemd';

const mounts = new SystemdMount(['--system'], options);
await mounts.mount({
  What: '/dev/disk/by-label/data',
  Where: '/mnt/data',
  Type: 'ext4',
  Options: 'ro,nosuid',
  automount: { idle: '5min' }, // mounts at the first use, and unmounts after 5 minutes without one
});
await mounts.unmount('/mnt/data');
```

- A mount needs root. In the user manager of a normal user it fails. That `['--user']` mounts in the user manager of root is not proved: systemd-mount(1) has the option, and the call never ran.
- `['--user']` alone and each connection with `--system` compile. `systemd-mount` has no `--capsule`, and refuses `--user` with `--machine=`.
- With no transport, `systemd-mount` follows the symlinks in `Where` and `What`, and the name comes from the folder at the end. Over `--host=` or `--machine=` it does not.
- A folder that has a unit rejects: "already loaded or has a fragment file". A mount that failed keeps its unit until `resetFailed()` of its `Mount`.
- `unmount()` stops the mount and the automount of the folder, also those that have a file. It rejects while the start of the mount is in the queue.
- `noBlock: true` works for both calls. There is no `jobMode`: `systemd-mount` has no `--job-mode`.
- systemd keeps the mount in a file of its own and reads it again at a reload. A value that would change there is a `RangeError` that names the key and does not hold the value: a newline, a space at an end, an empty text. So are the options that work only in `/etc/fstab`, such as `noauto`.
- Other users of the machine can read the arguments of `systemd-mount` while it runs, so put no password in `Options` or `What`.
- The tests run in a container, which can mount nothing: they prove the values that the manager gets, the arguments and the errors. A mount and an automount worked in the virtual machine.

## Put processes that run into a scope

`Busctl` runs the program `busctl` for one call of the manager, `StartTransientUnit` with the PIDs of the processes. `systemd-run --scope` only starts a new program in a scope. In systemd 263, the socket method `io.systemd.Unit.StartTransient` takes `PIDs` too (`varlink-scope.c` of systemd: read, not run; zukhruf #11004), and 259 does not have it.

```ts
import { Busctl } from '@zukhruf/systemd';

const name = 'com.example.import.scope';
await new Busctl(['--user'], options).scope({ name, pids: [4321, 4322] });
```

- `scope()` resolves when the job of the scope is over. `busctl` answers before the manager moves the processes, so each call also runs `systemctl show`, again every 50 ms until the job is over. A slice that starts slowly makes the call wait. There is no deadline. `signal` ends the wait, and so does a `systemctl show` that fails: the call then rejects with its error, such as a `ManagerUnavailableError` when the manager is gone. While the manager runs, the job goes on, and can still move the processes.
- It rejects with `ProcessesNotMovedError` when the manager did not move each process, such as one of another user in a user manager. The processes that it moved stay in the scope, which is `failed` and keeps its name until `resetFailed()`.
- A process that is gone rejects, and the call then moves none. So does a name that is in use, and the name of an instance, such as `a@b.scope`.
- A scope that is gone after its job counts as moved, because a scope ends with its last process. A scope that never started looks the same: its slice failed, a drop-in for scopes has a condition that does not hold or `CollectMode=inactive-or-failed`, or somebody cancelled the job. On systemd 259 a process that ended after the call leaves an empty scope that runs: stop it.
- A `0` in `pids` is a `RangeError`: systemd reads it as `busctl` itself. So is a `Description` that is empty or has a newline: systemd ignores the first, and 259 reads the text after the newline as another key at the next reload.
- The numbers are those of the machine of the manager, so over `--host=` a PID is one of the other machine. The tests move processes with `['--user']` and over `--host=`. In a probe, `['--system']` and `['--user', '--machine=<user>@.host']` moved a process on both versions, and `['--system', '--machine=.host']` on 263 only: 259 answered "Protocol error".
- For a limit, call `setProperties()` of the [`Scope`](#start-stop-and-read-one-unit).

## Ask and drive the manager

`Manager` asks a manager about itself and its units, and tells it what to do.

```ts
await manager.state(); // running
for (const unit of await manager.units({ states: ['failed'] }))
  console.log(unit.name, unit.description);
await manager.reload();
```

| Call              | What it runs                                                                                                  | What to know                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `state()`         | `is-system-running`; with `wait: true` again every 50 ms, until the state is not `initializing` or `starting` | `degraded` means that a unit failed. `offline`: systemd did not start this machine, or this is a chroot with no way to its manager. Another manager that nobody reaches rejects with `ManagerUnavailableError`. `wait: true` has no deadline. `signal` ends the wait, and so does a look that fails, with its error. A manager that begins to stop before its start is over gives `stopping` |
| `units(filter)`   | `list-units --all --output=json`, with `--type`, `--state` and the patterns                                   | A unit fits when its type, one of its states and its name fit. `{}` gives each unit in memory. A state is a word that systemd 263 has for a unit in memory. `enabled` is none: it is a state of a unit file, and `UnitFiles.list()` gives those. systemd 259 does not have `running-revalidating` and `refresh-credentials`, and matches no unit for them                                    |
| `unitByPid(pid)`  | `whoami`                                                                                                      | It needs systemd 254. The answer depends on the manager: a service of a user manager is `user@<uid>.service` for the system manager. A process that belongs to no unit of the manager rejects with `ProgramFailedError`                                                                                                                                                                      |
| `machines()`      | `list-machines --output=json`                                                                                 | Only a `Manager` of `['--system']` has it. This machine has the `kind` `host`, and each container `container`, with the name that `--machine=` takes. One whose manager does not answer has the state `unknown` and no `failedUnits` and `jobs`                                                                                                                                              |
| `reload()`        | `daemon-reload`                                                                                               | It reads the files of all units again                                                                                                                                                                                                                                                                                                                                                        |
| `reexecute()`     | `daemon-reexec`                                                                                               | A service keeps its process                                                                                                                                                                                                                                                                                                                                                                  |
| `enqueueMarked()` | `enqueue-marked`, with `--no-block` for `noBlock: true`                                                       | It needs systemd 260. An older one rejects with `ProgramFailedError`, "Unknown command verb"                                                                                                                                                                                                                                                                                                 |
| `exit(exitCode)`  | `exit`                                                                                                        | **For the system manager of a machine that is no container it is a `poweroff`**, says systemctl(1). It resolves when the job is in the queue. The code is 0 to 255; another one rejects with `ProgramFailedError`                                                                                                                                                                            |
| `switchRoot()`    | `switch-root`                                                                                                 | Only in an initrd; everywhere else it rejects with `ProgramFailedError`. The manager then kills the calling process with SIGTERM. Without `init`, systemctl takes the `init=` of the kernel command line. No test runs it to its end: it worked in the virtual machine                                                                                                                       |

`state({ wait: true })` does not use the `--wait` of systemctl, because that of systemd 259 can wait for ever. Over a bus, such as with `--machine=`, systemctl 259 does not subscribe to the signal that ends its wait. In a probe where the start ended after the command began, `is-system-running --wait` did not return in the 6 seconds after the start ended in 40 of 40 runs on 259, and in 0 of 40 on 263.

`units()` and `machines()` reject when systemctl prints a word that their types do not have, such as a state that is newer than systemd 263.

## Run a verb of systemctl

`systemctl()` runs a verb with the options that select the manager, and gives its stdout. Put `--` before the names of units: systemctl reads `-.mount` as an option without it.

```ts
await manager.systemctl(['start', '--', 'com.example.sync.service']);
```

A code that is not 0 rejects, also when it is an answer. `is-active` of a unit that does not run exits with 3 and prints `inactive`: a `ProgramFailedError` whose `stdout` is `inactive\n` and whose `stderr` is empty.

Give one unit in each call of a verb that queues jobs, such as `start` and `stop`. systemctl 259 sends one request for each name, and goes on after a bad one. 263 queues all names of a call together, so one bad name stops the good ones too: `stop -- bad.service b.service` left `b.service` active. The handles of the units, such as `Service`, take one unit.

## List and cancel jobs, and change the environment and the settings of a manager

Three classes take a `Manager`, of a user or of the system. They work the same on both, and only root changes the system manager.

```ts
import { Jobs, ManagerEnvironment, ManagerSettings } from '@zukhruf/systemd';

const jobs = new Jobs(manager);
for (const job of await jobs.list()) console.log(job.id, job.unit, job.state);
for (const job of await jobs.order())
  console.log(
    job.unit,
    job.state,
    job.waitsFor.map(({ unit }) => unit),
  );
await jobs.cancelAll();

const environment = new ManagerEnvironment(manager);
await environment.set({ LANG: 'C.UTF-8', NOTE: 'two\nlines' });
const { NOTE } = await environment.read();
await environment.unset(['LANG', 'NOTE']);

const settings = new ManagerSettings(manager);
await settings.setLogLevel('debug');
await settings.logTarget(); // journal
await settings.setServiceWatchdogs(false);
```

- `order()` gives each job with the jobs that it `waitsFor` and those that it `blocks`, as systemd says it. `After=` alone does not tell: a job waits only for other jobs, and a stop goes before a start. For two oneshot services, the second with `After=` the first, the second is `waiting` and waits for the first, and the first is `running` and waits for none. systemctl asks for each job by itself, so a job that `waitsFor` names can be gone from the queue, or not be in it yet.
- `cancel()` of a job that is not in the queue rejects with `ProgramFailedError`, after it cancelled the other jobs of the call.
- `set()` changes what the manager gives to each process that it starts from then on. It sets all variables or none: systemd refuses the call for one wrong name, and for `{}`.
- `unset()` takes back what `set()` did. A variable that the manager has from its own start, such as `PATH`, gets its first value again.
- `read()` gives each value exactly as `set()` took it. `set()` rejects with a `RangeError` for a NUL and for half of a surrogate pair, which no argument of a program can hold, and both `set()` and `unset()` for a name with a `=`. For a value that is longer than the kernel takes in one argument, `systemctl` does not start, and `set()` rejects with the `SpawnRefusedError` (`E2BIG`) of [@zukhruf/process](../../process/README.md).
- **A value that you set is not secret on the machine.** It is in the arguments of `systemctl` while that runs, and each user who reaches the manager can read it with `show-environment`. The errors of this class have the names of the variables and no value.
- `logLevel()` and `logTarget()` of `ManagerSettings` read how much the manager itself logs and where to, and `setLogLevel()` and `setLogTarget()` change it.
- `serviceWatchdogs()` says whether the `WatchdogSec` of a service has its effect, and `setServiceWatchdogs()` changes that for each service of the manager.
- systemd reads the log targets `syslog` and `syslog-or-kmsg` as `journal` and `journal-or-kmsg`, so `LogTarget` does not have them.

## Errors

After a code that is not 0, the package asks what the code means, because one code has many causes: `start` exits with 4 for a user without permission, and also for root when the unit has `RefuseManualStart=yes`.

| Error                              | When                                                                                                                                                                                                                                                                                                                                                            | What to do                                                                                                                                                                            |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SystemdUnavailableError`          | A program of systemd, such as `systemctl`, is not on the `PATH` of `env`. `cause` is the `ProgramNotFoundError` of [@zukhruf/process](../../process/README.md).                                                                                                                                                                                                 | Skip the work on this system                                                                                                                                                          |
| `PermissionDeniedError`            | systemd wrote `Access denied`, or refused the connection, as for the manager of another user. `cause` is the `ProgramFailedError` with the code and the words. Or this process may not read or change a folder or a file, and `cause` is the error of Node.js. Or the folder of the [lock](#two-calls-on-one-manager) is not private, and the message names it. | Run as root, or use the user manager. Remove a folder of the lock that is not private                                                                                                 |
| `ManagerUnavailableError`          | A program runs, and does not reach the manager: a `show` of its version fails too. It has the failure of the program that you called. Also in a chroot, and when the ssh of `--host=` fails.                                                                                                                                                                    | Set `XDG_RUNTIME_DIR` or `DBUS_SESSION_BUS_ADDRESS`, log in, or turn lingering on. For `--host=`, read the line of ssh in `stderr`                                                    |
| `ClientSideInstallError`           | A verb on unit files over `--host=`, `--machine=` or `--capsule=`, where this process does not reach `/run/systemd/system/`: on a machine that systemd did not boot, such as an app container, or in a chroot without the folder. systemctl would use the files of this machine and exit with 0. Nothing ran.                                                   | Run the program on a machine with systemd, or run `systemctl` on the other machine over ssh                                                                                           |
| `UnitNotFoundError`                | A verb of `UnitFiles` or of a unit failed, and `unit` has no file. Or the job of a `trigger()` failed, and the unit that it starts is not there.                                                                                                                                                                                                                | Install the unit                                                                                                                                                                      |
| `UnitMaskedError`                  | The same two, and `unit` is masked. Or an install found a mask in its folder, or in one that systemd reads first.                                                                                                                                                                                                                                               | `unmask()` it, or leave it                                                                                                                                                            |
| `UnitLinkedError`                  | An install found a symlink at the place of `unit` that is no mask.                                                                                                                                                                                                                                                                                              | Remove the symlink, or use another name. `disable()` removes one of systemctl, and for an `Alias=` it disables the real unit                                                          |
| `UnitShadowedError`                | systemd loads `by` for `unit`, and not the file of the install.                                                                                                                                                                                                                                                                                                 | Remove `by`, or wait until the transient unit ends                                                                                                                                    |
| `DropInLinkedError`                | An install found a symlink at `path`, the place of `dropIn`, or at its folder.                                                                                                                                                                                                                                                                                  | Remove the symlink. When it is at `path` and not at the folder, another name works too                                                                                                |
| `DropInShadowedError`              | systemd reads `by`, and not a drop-in of the same path in the folder of the install.                                                                                                                                                                                                                                                                            | Remove `by`, or use another name                                                                                                                                                      |
| `CallerUnitError`                  | As far as the relations of systemd say, the call would stop or restart `unit`, which this process runs in. Or one of its jobs waits for a job of `unit`. `found` says [how far the call came](#install-from-inside-a-unit).                                                                                                                                     | Run the call in a transient unit, with `SystemdRun`, and do not wait for it. For `'in the queue'`, you can also call again when the start, the stop or the reload of `unit` has ended |
| `UnitRefusedError`                 | A verb of a unit, an install or the job of a `trigger()` failed, and the manager refuses the file of `unit`. `loadError` has the reason.                                                                                                                                                                                                                        | Fix the file, and `reload()`                                                                                                                                                          |
| `ProcessesNotMovedError`           | `Busctl.scope()`: the manager did not move each process into `unit`.                                                                                                                                                                                                                                                                                            | Read the journal of the manager, then `resetFailed()` of the `Scope`                                                                                                                  |
| `InvalidExpressionError`           | `systemd-analyze` refused the text of a calendar, a span or a timestamp. The message holds neither the text nor the reason.                                                                                                                                                                                                                                     | Fix the `text`; `stderr` says why                                                                                                                                                     |
| `ProgramFailedError`               | Each other code that is not 0, such as a job that failed, or an unknown unit in a call of `systemctl()`.                                                                                                                                                                                                                                                        | Read `stderr`, or `stdout` when `stderr` is empty                                                                                                                                     |
| `ExitError` of `@zukhruf/process`  | A signal ended the program, so it has no code.                                                                                                                                                                                                                                                                                                                  | Run it again                                                                                                                                                                          |
| `StartError` of `@zukhruf/process` | The program could not start for another reason than a missing program, such as no permission to run it, a deleted folder of the calling program, or no `/bin/sh` on the machine.                                                                                                                                                                                | Read `cause`                                                                                                                                                                          |
| the reason of `signal`             | The signal aborted.                                                                                                                                                                                                                                                                                                                                             |                                                                                                                                                                                       |

**In the first moments of a manager, a failed call can reject with a `ProgramFailedError`** ("Connection refused") and not with a `ManagerUnavailableError`. The manager then began to listen after the call failed and before the package asked why. A probe on systemd 259 saw it while a user manager started. `state({ wait: true })` can reject in the same way, because it waits for the end of a start, and not for a manager to be there.

Each but the last three is a `SystemdError`. `UnitNotFoundError`, `UnitMaskedError`, `UnitRefusedError`, `ManagerUnavailableError` and `ProgramFailedError` are also `ProgramError`s: they carry `program`, `args`, `exitCode`, `stdout` and `stderr`.

**What a message holds.** The message of a `ProgramError` has the text of `stderr` and never that of `stdout`, because a host prints a message, and `status` prints the journal of a unit, which can hold a secret. After a failed `enable`, that text can quote the names of units in the `[Install]` section of your file. For `systemd-analyze`, `systemd-run`, `systemd-mount` and `setProperties()` the message says only that their words are in `stderr`, and an `ExitError` has no `stderr`: the first quotes the files and the texts that it reads, and the others the values that systemd refuses. Read the field `stderr` on purpose.

**What the fields hold.** `console.log(error)` prints the fields of an error too, so a host that logs whole errors prints them:

- `args` has the name of each setting and not its value, for each program: `--property=MemoryMax` is left of `--property=MemoryMax=2G`. No word of the command that `systemd-run` starts is there, and no description of `Busctl.scope()`. What names something stays: a unit, a path, a process, and the source of a mount, also one that holds a password.
- `stderr` can quote a value that systemd refuses.
- `stdout` can hold a journal, and after `verify()` each value of the units.

Output that this package cannot read rejects with a plain `Error`: it names the property, or the row and the columns of a table, and never a value.

When the folder of the unit files is behind more than 40 symlinks, each call of a local manager that reads or writes there rejects with an error that has the `code` `ELOOP`, and that is no `SystemdError`. When only the folder in `/run` is in a circle of symlinks, an `uninstall()` from the folder that stays rejects with a `ProgramFailedError`: "Too many levels of symbolic links". The unit file stays, but the symlink of its `[Install]` section can be gone by then (probed for a user manager on 263 and 259; the symlink was gone on 263, and the probe did not look at it on 259).

A `RangeError` is for an input that the package refuses. Examples are a [value](#write-a-value-of-a-unit-file), a [name](#name-a-unit), two unit files with one name or an empty unit file in an install, a `0` in the `pids` of `Busctl.scope()`, a file that `verify()` cannot judge, and the symlinks of [a folder in a tree](#a-tree-cannot-lead-out-of-itself), such as one that leads out of the tree, a circle, or more than 15 on the way to the folder. [ADR 0005](./docs/adr/0005-a-type-refuses-what-it-can-say-systemd-reports-what-it-reports-and-a-rangeerror-stops-a-value-that-systemd-would-lose-or-fail-on-without-naming-its-key.md) has the rule for values, and the checks that are wider than it.

## What the package does not do

- **It installs nothing on another machine.** The folder of the unit files is not here, so only `UserManager`, `SystemManager` and `UnitFileTree` have an `install()`.
- **It does not turn lingering on.** That is logind's: `loginctl enable-linger`, loginctl(1). `lingering()` only reads it.
- **It reads no logs.** journalctl(1) does. `StandardOutput: { append: '…' }` gives a file.
- **It has no shutdown with a message or a time, no inhibitor and no sessions.** They are logind's: loginctl(1), systemd-inhibit(1). The manager's part is a start of `reboot.target` or `suspend.target`.
- **It does not choose the boot entry.** The boot loader does: bootctl(1).
- **It is not for the inside of a service.** `sd_notify`, the sockets that a service gets and the watchdog belong to the program that runs: sd_notify(3), sd_listen_fds(3).
- **It writes no generator, no preset file and no `system.conf`.** They belong to the maker of a distribution and to the admin of the machine: systemd.generator(7), systemd.preset(5), systemd-system.conf(5). `catConfig()` reads the last one.
- **It encrypts no credential.** systemd-creds(1) does, and `LoadCredentialEncrypted` takes the result.
- **It has no tags of devices and no list of disks.** They are udev's: udev(7).
- **It manages no containers and no images of whole systems.** machinectl(1), portablectl(1) and systemd.nspawn(5) do.
- **It never asks for root.** It runs no `sudo` and no password prompt.
- **It parses no unit file that it did not write.** `show()` gives what the manager read, and `cat()` the text.
- **It does not push changes of a unit.** `state()`, `start({ wait: true })` and `wait()` say whether a unit is done.
- **It does not turn a schedule of another format, such as RFC 5545, into `OnCalendar`.** The rules of that format belong to the program that has the schedule. `calendar()` takes the text of systemd.time(7).
- **It has no method for 25 of the 39 verbs of systemd-analyze(1) of systemd 263.** [ADR 0001](./docs/adr/0001-the-package-covers-the-whole-domain-of-systemd-with-no-first-version-and-gives-the-reason-for-each-part-that-stays-out.md) has the reasons in full:
  - `time`, `blame`, `critical-chain` and `dot` show facts that `startup()`, `Manager.show()` and `related()` give.
  - `capability` and `architectures` list words that the types have already, and facts of the kernel and the processor.
  - `transient-settings` lists keys for a transient unit. The types of `SystemdRun` have the ones that the package takes, and leave out others, such as the [seven that a reload loses](#run-a-program-as-a-unit-with-no-file).
  - `io-uring-filter` lists the names that `IOUringFilter` takes. `verify()` gives the words of systemd about a wrong one.
  - `restart-delays` calculates from keys of a service whose properties `show()` gives.
  - `dump` and `malloc` print a text that "should not be parsed by applications".
  - `unit-gdb` and `unit-shell` give a person a debugger or a shell in a service that runs.
  - `compare-versions` and `image-policy` are about versions and disk images, and not about units.
  - `smbios11`, `chid`, `has-tpm2`, `identify-tpm2`, `pcrs`, `nvpcrs`, `srk` and `cpu-features` are about the firmware, the TPM and the processor of the machine. `inspect-elf` and `dlopen-metadata` read ELF files.

## API

The names with a `…` have more members: `src/directives.generated.ts` has them all. Each class of a unit file has a `name`, a `text` and a `manager`, and is a `UnitFile`.

```ts
import type { Clock } from '@zukhruf/async';
import type { Environment } from '@zukhruf/process';

interface SystemdOptions {
  env: Environment;
  clock: Clock;
}

interface CancelOptions {
  signal?: AbortSignal;
}

type OwnConnection =
  readonly [runtimeScope: '--user'] | readonly [runtimeScope: '--system'];

type LocalConnection =
  | OwnConnection
  | readonly [
      runtimeScope: '--user' | '--system',
      transport: `--machine=${string}`,
    ]
  | readonly [transport: `--capsule=${string}`];

type SystemConnection =
  | readonly [runtimeScope: '--system']
  | readonly [
      runtimeScope: '--system',
      transport: `--host=${string}` | `--machine=${string}`,
    ];

type Connection = LocalConnection | SystemConnection;

interface Systemctl {
  systemctl(
    args: readonly [verb: string, ...args: string[]],
    options?: CancelOptions,
  ): Promise<string>;
}

type StopOptions = CancelOptions & {
  jobMode?: JobMode;
  noBlock?: true;
};

class Manager<C extends Connection = Connection> implements Systemctl {
  readonly connection: C;
  constructor(connection: C, options: SystemdOptions);
  systemctl(
    args: readonly [verb: string, ...args: string[]],
    options?: CancelOptions,
  ): Promise<string>;
  state(options?: CancelOptions & { wait?: true }): Promise<SystemState>;
  show<N extends ManagerProperty>(
    names: readonly [N, ...N[]],
    options?: CancelOptions,
  ): Promise<Readonly<Record<N, string>>>;
  units(
    { types, states, patterns }: UnitFilter,
    options?: CancelOptions,
  ): Promise<readonly UnitSummary[]>;
  unitByPid(pid: number, options?: CancelOptions): Promise<UnitName>;
  machines(
    this: Manager<readonly [runtimeScope: '--system']>,
    options?: CancelOptions,
  ): Promise<readonly Machine[]>;
  reload(options?: CancelOptions): Promise<void>;
  reexecute(options?: CancelOptions): Promise<void>;
  enqueueMarked(options?: CancelOptions & { noBlock?: true }): Promise<void>;
  exit(exitCode: number, options?: CancelOptions): Promise<void>;
  switchRoot(
    root: AbsolutePath,
    init?: AbsolutePath,
    options?: CancelOptions,
  ): Promise<void>;
}

interface UnitFilter {
  types?: readonly [UnitType, ...UnitType[]];
  states?: readonly [StateWord, ...StateWord[]];
  patterns?: readonly [string, ...string[]];
}

interface UnitSummary {
  readonly name: UnitName;
  readonly loadState: LoadState;
  readonly activeState: ActiveState;
  readonly subState: string;
  readonly description: string;
}

type Machine = {
  readonly kind: 'host' | 'container';
  readonly name: string;
} & (
  | {
      readonly state: ReachedState;
      readonly failedUnits: number;
      readonly jobs: number;
    }
  | { readonly state: 'unknown' }
);

type ReachedState = Exclude<SystemState, 'offline' | 'unknown'>;

type SystemState =
  | 'initializing'
  | 'starting'
  | 'running'
  | 'degraded'
  | 'maintenance'
  | 'stopping'
  | 'offline'
  | 'unknown';

type UnitType =
  | 'service'
  | 'socket'
  | 'device'
  | 'mount'
  | 'automount'
  | 'swap'
  | 'target'
  | 'path'
  | 'timer'
  | 'slice'
  | 'scope';

type UnitName<T extends UnitType = UnitType> = `${string}.${T}`;
type TemplateName<T extends UnitType = UnitType> = `${string}@.${T}`;
type AbsolutePath = `/${string}`;

/** The words of systemd 263: 7 for LoadState, 8 for ActiveState and for LogLevel, 10 for JobMode. StateWord has 67: the first two, and the sub states of each unit type. */
type LoadState = 'loaded' | 'not-found' | 'masked' | …;
type ActiveState = 'active' | 'inactive' | 'failed' | …;
type StateWord = LoadState | ActiveState | 'dead' | 'running' | …;
type JobMode = 'replace' | 'fail' | …;
type LogLevel =
  'emerg' | 'alert' | 'crit' | 'err' | 'warning' | 'notice' | 'info' | 'debug';

/** The names of org.freedesktop.systemd1(5): 145 for a manager, and 103 for each unit. */
type ManagerProperty = 'Version' | 'Features' | 'Virtualization' | …;
type UnitProperty = 'Id' | 'LoadState' | 'FragmentPath' | …;
/** ServiceProperty, SocketProperty, MountProperty, SwapProperty, AutomountProperty, PathProperty, TimerProperty, SliceProperty, ScopeProperty and DeviceProperty have those of one unit type. */
type ServiceProperty = 'MainPID' | 'ExecStart' | 'MemoryPeak' | …;
/** 28 relations. */
type UnitRelation = 'Wants' | 'WantedBy' | 'After' | …;
/** Each unit type has its own: SocketSubState and SocketResult, MountSubState and MountResult, and so on. A target, a slice and a device have no result. */
type ServiceSubState = 'dead' | 'running' | 'exited' | …;
type ServiceResult = 'success' | 'exit-code' | 'signal' | …;

/** A handle: it holds no state. The package exports UnitView, StartableUnit and ProcessUnit as types only. */
abstract class UnitView<
  N extends UnitName,
  S extends Loaded,
  P extends string,
  C extends Connection = Connection,
> {
  readonly manager: Manager<C>;
  readonly name: N;
  constructor(manager: Manager<C>, name: N);
  abstract state(options?: CancelOptions): Promise<NotLoaded | S>;
  show<K extends P>(
    names: readonly [K, ...K[]],
    options?: CancelOptions,
  ): Promise<Readonly<Record<K, string>>>;
  related(
    relation: UnitRelation,
    options?: CancelOptions,
  ): Promise<readonly UnitName[]>;
  cat(
    this: UnitView<N, S, P, OwnConnection>,
    options?: CancelOptions,
  ): Promise<string>;
  setProperties(
    properties: LiveUnitProperties,
    options?: RuntimeOptions,
  ): Promise<void>;
}

/** Each name but that of a scope. */
type RestartableName<N extends UnitName> = [N] extends [UnitName<'scope'>]
  ? UnitName<Exclude<UnitType, 'scope'>>
  : N;

abstract class StartableUnit<
  N extends UnitName,
  S extends Loaded,
  P extends string,
  C extends Connection = Connection,
> extends UnitView<N, S, P, C> {
  start(options?: JobOptions & { jobMode?: StartJobMode }): Promise<void>;
  stop(options?: StopOptions & { jobMode?: StopJobMode }): Promise<void>;
  restart(
    this: StartableUnit<RestartableName<N>, S, P, C>,
    options?: JobOptions & { jobMode?: RestartJobMode },
  ): Promise<void>;
  tryRestart(
    options?: StopOptions & { jobMode?: RestartJobMode },
  ): Promise<void>;
  reloadOrRestart(
    this: StartableUnit<RestartableName<N>, S, P, C>,
    options?: StopOptions & { jobMode?: RestartJobMode },
  ): Promise<void>;
  tryReloadOrRestart(
    options?: StopOptions & { jobMode?: RestartJobMode },
  ): Promise<void>;
  isolate(options?: Omit<StopOptions, 'jobMode'>): Promise<void>;
  wait(options?: CancelOptions): Promise<void>;
  resetFailed(options?: CancelOptions): Promise<void>;
}

abstract class ProcessUnit<
  N extends UnitName,
  S extends Loaded,
  P extends string,
  C extends Connection = Connection,
> extends StartableUnit<N, S, P, C> {
  kill<G extends ProcessSignal>(
    processSignal: G,
    options?: ControlKillOptions<G>,
  ): Promise<void>;
  clean(
    what: readonly [CleanResource, ...CleanResource[]],
    options?: CancelOptions,
  ): Promise<void>;
}

class Unit<
  N extends UnitName = UnitName,
  C extends Connection = Connection,
> extends StartableUnit<N, Loaded, UnitProperty, C> {
  state(options?: CancelOptions): Promise<NotLoaded | Loaded>;
}

class Service<C extends Connection = Connection> extends ProcessUnit<
  ServiceName,
  LoadedService,
  UnitProperty | ServiceProperty,
  C
> {
  state(options?: CancelOptions): Promise<NotLoaded | LoadedService>;
  kill<G extends ProcessSignal>(
    processSignal: G,
    options?: KillOptions<G>,
  ): Promise<void>;
  setProperties(
    properties: LiveProperties<C> & LiveInterfaces & LiveManagedOOM,
    options?: RuntimeOptions,
  ): Promise<void>;
  reload(options?: StopOptions & { jobMode?: RestartJobMode }): Promise<void>;
  freeze(options?: CancelOptions): Promise<void>;
  thaw(options?: CancelOptions): Promise<void>;
  bind(
    this: Service<SystemConnection>,
    source: AbsolutePath,
    options?: MountOptions,
  ): Promise<void>;
  mountImage(
    this: Service<SystemConnection>,
    image: AbsolutePath,
    destination: AbsolutePath,
    options?: Omit<MountOptions, 'destination'>,
  ): Promise<void>;
  logLevel(options?: CancelOptions): Promise<LogLevel>;
  setLogLevel(level: LogLevel, options?: CancelOptions): Promise<void>;
  logTarget(options?: CancelOptions): Promise<string>;
  setLogTarget(target: string, options?: CancelOptions): Promise<void>;
}

class Timer<C extends Connection = Connection> extends StartableUnit<
  TimerName,
  LoadedTimer,
  UnitProperty | TimerProperty,
  C
> {
  state(options?: CancelOptions): Promise<NotLoaded | LoadedTimer>;
  cleanState(options?: CancelOptions): Promise<void>;
}

class Socket<C extends Connection = Connection> extends ProcessUnit<
  SocketName,
  LoadedSocket,
  UnitProperty | SocketProperty,
  C
> {
  state(options?: CancelOptions): Promise<NotLoaded | LoadedSocket>;
  setProperties(
    properties: LiveProperties<C> & LiveInterfaces,
    options?: RuntimeOptions,
  ): Promise<void>;
}

class Mount<C extends Connection = Connection> extends ProcessUnit<
  MountName,
  LoadedMount,
  UnitProperty | MountProperty,
  C
> {
  state(options?: CancelOptions): Promise<NotLoaded | LoadedMount>;
  setProperties(
    properties: LiveProperties<C> & LiveInterfaces,
    options?: RuntimeOptions,
  ): Promise<void>;
  reload(options?: StopOptions & { jobMode?: RestartJobMode }): Promise<void>;
}

class Swap<C extends Connection = Connection> extends ProcessUnit<
  SwapName,
  LoadedSwap,
  UnitProperty | SwapProperty,
  C
> {
  state(options?: CancelOptions): Promise<NotLoaded | LoadedSwap>;
}

class Automount<C extends Connection = Connection> extends StartableUnit<
  AutomountName,
  LoadedAutomount,
  UnitProperty | AutomountProperty,
  C
> {
  state(options?: CancelOptions): Promise<NotLoaded | LoadedAutomount>;
}

class Target<C extends Connection = Connection> extends StartableUnit<
  TargetName,
  LoadedTarget,
  UnitProperty,
  C
> {
  state(options?: CancelOptions): Promise<NotLoaded | LoadedTarget>;
}

class PathUnit<C extends Connection = Connection> extends StartableUnit<
  PathName,
  LoadedPath,
  UnitProperty | PathProperty,
  C
> {
  state(options?: CancelOptions): Promise<NotLoaded | LoadedPath>;
}

class Slice<C extends Connection = Connection> extends StartableUnit<
  SliceName,
  LoadedSlice,
  UnitProperty | SliceProperty,
  C
> {
  state(options?: CancelOptions): Promise<NotLoaded | LoadedSlice>;
  kill(processSignal: ProcessSignal, options?: SliceKillOptions): Promise<void>;
  setProperties(
    properties: LiveProperties<C> & LiveManagedOOM,
    options?: RuntimeOptions,
  ): Promise<void>;
  freeze(options?: CancelOptions): Promise<void>;
  thaw(options?: CancelOptions): Promise<void>;
}

class Scope<C extends Connection = Connection> extends UnitView<
  ScopeName,
  LoadedScope,
  UnitProperty | ScopeProperty,
  C
> {
  state(options?: CancelOptions): Promise<NotLoaded | LoadedScope>;
  stop(options?: StopOptions & { jobMode?: StopJobMode }): Promise<void>;
  kill(processSignal: ProcessSignal, options?: ScopeKillOptions): Promise<void>;
  setProperties(
    properties: LiveProperties<C> & LiveManagedOOM,
    options?: RuntimeOptions,
  ): Promise<void>;
  freeze(options?: CancelOptions): Promise<void>;
  thaw(options?: CancelOptions): Promise<void>;
  resetFailed(options?: CancelOptions): Promise<void>;
}

class Device<C extends Connection = Connection> extends UnitView<
  DeviceName,
  LoadedDevice,
  UnitProperty | DeviceProperty,
  C
> {
  state(options?: CancelOptions): Promise<NotLoaded | LoadedDevice>;
}

type NotLoaded = { readonly activeState: ActiveState } & (
  | { readonly loadState: 'not-found' }
  | { readonly loadState: 'masked' }
  | {
      readonly loadState: 'bad-setting' | 'error';
      readonly loadError: string;
    }
);

interface Loaded {
  readonly loadState: 'loaded';
  readonly activeState: ActiveState;
  readonly subState: string;
  readonly unitFileState: UnitFileState | 'bad' | undefined;
}

interface LoadedService extends Loaded {
  readonly subState: ServiceSubState;
  readonly result: ServiceResult;
  readonly mainPid: number | undefined;
  readonly lastExit: ServiceExit | undefined;
}

type ServiceExit =
  | {
      readonly exitCode: number;
      readonly signal?: undefined;
    }
  | {
      readonly signal: SignalName | CountedSignal | 32 | 33;
      readonly exitCode?: undefined;
    };

interface LoadedTimer extends Loaded {
  readonly subState: TimerSubState;
  readonly result: TimerResult;
  readonly nextElapse: NextElapse;
  readonly lastTrigger: Temporal.Instant | undefined;
}

interface NextElapse {
  readonly calendar: Temporal.Instant | undefined;
  readonly monotonic: Temporal.Duration | undefined;
}

interface LoadedSocket extends Loaded {
  readonly subState: SocketSubState;
  readonly result: SocketResult;
  readonly listen: readonly {
    readonly type: string;
    readonly address: string;
  }[];
  readonly connections: {
    readonly open: number;
    readonly accepted: number;
    readonly refused: number;
  };
}

interface LoadedMount extends Loaded {
  readonly subState: MountSubState;
  readonly result: MountResult;
  readonly what: string | undefined;
  readonly where: AbsolutePath | undefined;
}

interface LoadedSwap extends Loaded {
  readonly subState: SwapSubState;
  readonly result: SwapResult;
  readonly what: AbsolutePath | undefined;
}

interface LoadedAutomount extends Loaded {
  readonly subState: AutomountSubState;
  readonly result: AutomountResult;
  readonly where: AbsolutePath | undefined;
}

interface LoadedTarget extends Loaded {
  readonly subState: TargetSubState;
}

interface LoadedPath extends Loaded {
  readonly subState: PathSubState;
  readonly result: PathResult;
}

interface LoadedSlice extends Loaded {
  readonly subState: SliceSubState;
}

interface LoadedScope extends Loaded {
  readonly subState: ScopeSubState;
  readonly result: ScopeResult;
}

interface LoadedDevice extends Loaded {
  readonly subState: DeviceSubState;
  readonly sysfsPath: AbsolutePath | undefined;
}

type ServiceName = UnitName<'service'>;
type SocketName = UnitName<'socket'>;
type MountName = UnitName<'mount'>;
type SwapName = UnitName<'swap'>;
type AutomountName = UnitName<'automount'>;
type TargetName = UnitName<'target'>;
type PathName = UnitName<'path'>;
type TimerName = UnitName<'timer'>;
type SliceName = UnitName<'slice'>;
type ScopeName = UnitName<'scope'>;
type DeviceName = UnitName<'device'>;
type StartJobMode = Exclude<JobMode, 'triggering'>;
type StopJobMode = Exclude<JobMode, 'isolate' | 'restart-dependencies'>;
type RestartJobMode = StartJobMode & StopJobMode;

type JobOptions = CancelOptions & { jobMode?: JobMode } & (
    | {
        noBlock?: never;
        wait?: never;
      }
    | {
        noBlock: true;
        wait?: never;
      }
    | {
        noBlock?: never;
        wait: true;
      }
  );

type KillWait = CancelOptions & { wait?: true };

type SignalValue<G extends ProcessSignal> = [G] extends [RealtimeSignal]
  ? number
  : never;

type KillOptions<G extends ProcessSignal> = KillWait &
  (
    | {
        whom?: 'main' | 'control' | 'all';
        subgroup?: never;
        value?: SignalValue<G>;
      }
    | {
        whom: 'cgroup';
        subgroup?: AbsolutePath;
        value?: never;
      }
  );

type ControlKillOptions<G extends ProcessSignal> = KillWait &
  (
    | {
        whom?: 'control' | 'all';
        subgroup?: never;
        value?: SignalValue<G>;
      }
    | {
        whom: 'cgroup';
        subgroup?: never;
        value?: never;
      }
  );

type ScopeKillOptions = KillWait & { value?: never } & (
    | {
        whom?: 'all';
        subgroup?: never;
      }
    | {
        whom: 'cgroup';
        subgroup?: AbsolutePath;
      }
  );

type SliceKillOptions = KillWait & {
  whom?: 'all' | 'cgroup';
  subgroup?: never;
  value?: never;
};

type CleanResource =
  'configuration' | 'state' | 'cache' | 'logs' | 'runtime' | 'fdstore' | 'all';

interface MountOptions extends CancelOptions {
  destination?: AbsolutePath;
  readOnly?: true;
  mkdir?: true;
}

/** For each unit type, and all that a `Unit`, a swap, an automount, a target, a path, a timer and a device take. */
type LiveUnitProperties = {
  Description?: string | { reset: true; then?: string };
  Markers?: Marker | readonly [`${'+' | '-'}${Marker}`, ...`${'+' | '-'}${Marker}`[]];
};
/** Each key also takes `{ reset: true, then?: … }`, but for one that systemd cannot reset. No `Specified`, and no percentage for a `Memory…` key and `TasksMax`. IPAccounting and NFTSet only for a SystemConnection. */
type LiveProperties<C extends Connection = Connection> = LiveUnitProperties & {
  CPUWeight?: number | 'idle' | { reset: true; then?: number | 'idle' };
  MemoryMax?: Size | 'infinity' | { reset: true; then?: Size | 'infinity' };
  …
};
/** For a service, a socket and a mount. */
type LiveInterfaces = { RestrictNetworkInterfaces?: … };
/** For a service, a slice and a scope. */
type LiveManagedOOM = { ManagedOOMSwap?: 'auto' | 'kill', … };

type Marker = 'needs-restart' | 'needs-reload' | 'needs-start' | 'needs-stop';

class Jobs {
  constructor(manager: Manager);
  list(options?: CancelOptions): Promise<readonly Job[]>;
  order(options?: CancelOptions): Promise<readonly OrderedJob[]>;
  cancel(
    ids: readonly [number, ...number[]],
    options?: CancelOptions,
  ): Promise<void>;
  cancelAll(options?: CancelOptions): Promise<void>;
}

interface Job {
  readonly id: number;
  readonly unit: UnitName;
  readonly type: string;
  readonly state: 'waiting' | 'running';
}

type RelatedJob = Omit<Job, 'state'>;

interface OrderedJob extends Job {
  readonly waitsFor: readonly RelatedJob[];
  readonly blocks: readonly RelatedJob[];
}

class ManagerEnvironment {
  constructor(manager: Manager);
  read(options?: CancelOptions): Promise<Readonly<Record<string, string>>>;
  set(
    variables: Readonly<Record<string, string>>,
    options?: CancelOptions,
  ): Promise<void>;
  unset(
    names: readonly [string, ...string[]],
    options?: CancelOptions,
  ): Promise<void>;
}

class ManagerSettings {
  constructor(manager: Manager);
  logLevel(options?: CancelOptions): Promise<LogLevel>;
  setLogLevel(level: LogLevel, options?: CancelOptions): Promise<void>;
  logTarget(options?: CancelOptions): Promise<LogTarget>;
  setLogTarget(target: LogTarget, options?: CancelOptions): Promise<void>;
  serviceWatchdogs(options?: CancelOptions): Promise<boolean>;
  setServiceWatchdogs(on: boolean, options?: CancelOptions): Promise<void>;
}

type LogTarget =
  | 'console'
  | 'console-prefixed'
  | 'kmsg'
  | 'journal'
  | 'journal-or-kmsg'
  | 'auto'
  | 'null';

interface UnitFolder<M extends ManagerKind> extends Systemctl {
  folder(options?: RuntimeOptions): Promise<AbsolutePath>;
  install(
    files: readonly [UnitFile<M>, ...UnitFile<M>[]],
    options?: RuntimeOptions,
  ): Promise<void>;
  uninstall(
    names: readonly UnitFileName[],
    options?: RuntimeOptions,
  ): Promise<void>;
  installed(options?: RuntimeOptions): Promise<readonly UnitFileName[]>;
  installDropIns(
    files: readonly [DropIn<M>, ...DropIn<M>[]],
    options?: RuntimeOptions,
  ): Promise<void>;
  uninstallDropIns(
    ids: readonly DropInId[],
    options?: RuntimeOptions,
  ): Promise<void>;
  installedDropIns(options?: RuntimeOptions): Promise<readonly DropInId[]>;
}

/** Exported as a type only. */
abstract class LocalManager<M extends ManagerKind, C extends OwnConnection>
  extends Manager<C>
  implements UnitFolder<M>
{
  constructor(connection: C, options: SystemdOptions);
  abstract folder(options?: RuntimeOptions): Promise<AbsolutePath>;
  install(
    files: readonly [UnitFile<M>, ...UnitFile<M>[]],
    options?: RuntimeOptions,
  ): Promise<void>;
  uninstall(
    names: readonly UnitFileName[],
    options?: RuntimeOptions,
  ): Promise<void>;
  installed(options?: RuntimeOptions): Promise<readonly UnitFileName[]>;
  installDropIns(
    files: readonly [DropIn<M>, ...DropIn<M>[]],
    options?: RuntimeOptions,
  ): Promise<void>;
  uninstallDropIns(
    ids: readonly DropInId[],
    options?: RuntimeOptions,
  ): Promise<void>;
  installedDropIns(options?: RuntimeOptions): Promise<readonly DropInId[]>;
}
class UserManager extends LocalManager<
  'any',
  readonly [runtimeScope: '--user']
> {
  constructor(options: SystemdOptions);
  folder(options?: RuntimeOptions): Promise<AbsolutePath>;
  lingering(options?: CancelOptions): Promise<boolean>;
}
class SystemManager extends LocalManager<
  ManagerKind,
  readonly [runtimeScope: '--system']
> {
  constructor(options: SystemdOptions);
  folder(options?: RuntimeOptions): Promise<AbsolutePath>;
}
/** A tree of `--global` takes only files with `manager: 'any'`. */
class UnitFileTree<T extends TreeTarget>
  implements UnitFolder<T[0] extends '--system' ? ManagerKind : 'any'>
{
  constructor(target: T, options: SystemdOptions);
  readonly target: T;
}

type TreeTarget =
  | readonly [runtimeScope: '--global']
  | readonly [
      runtimeScope: '--global' | '--system',
      root: `--root=${AbsolutePath}`,
    ];

class DiskImage implements Systemctl {
  constructor(
    image: AbsolutePath,
    options: SystemdOptions & { policy?: string },
  );
  systemctl(
    args: readonly [verb: string, ...args: string[]],
    options?: CancelOptions,
  ): Promise<string>;
}

class UnitFiles {
  constructor(place: Systemctl);
  list(
    patterns: readonly string[],
    options?: CancelOptions,
  ): Promise<readonly UnitFileSummary[]>;
  state(
    name: UnitName,
    options?: CancelOptions,
  ): Promise<UnitFileState | undefined>;
  enable(names: FileNames, options?: LinkOptions): Promise<void>;
  disable(names: FileNames, options?: RuntimeOptions): Promise<void>;
  reenable(names: FileNames, options?: LinkOptions): Promise<void>;
  mask(names: FileNames, options?: LinkOptions): Promise<void>;
  unmask(names: FileNames, options?: RuntimeOptions): Promise<void>;
  link(
    files: readonly [AbsolutePath, ...AbsolutePath[]],
    options?: LinkOptions,
  ): Promise<void>;
  preset(names: FileNames, options?: PresetOptions): Promise<void>;
  presetAll(options?: PresetOptions): Promise<void>;
  revert(names: FileNames, options?: CancelOptions): Promise<void>;
  addWants(
    target: TargetName,
    names: FileNames,
    options?: LinkOptions,
  ): Promise<void>;
  addRequires(
    target: TargetName,
    names: FileNames,
    options?: LinkOptions,
  ): Promise<void>;
  defaultTarget(options?: CancelOptions): Promise<TargetName>;
  setDefaultTarget(name: TargetName, options?: CancelOptions): Promise<void>;
}

type FileNames = readonly [UnitFileName, ...UnitFileName[]];

interface RuntimeOptions extends CancelOptions {
  runtime?: true;
}

interface LinkOptions extends RuntimeOptions {
  force?: true;
}

interface PresetOptions extends LinkOptions {
  only?: 'enable' | 'disable';
}

type UnitFileName = UnitName<Exclude<UnitType, 'scope'>>;

type UnitFileState =
  | 'enabled'
  | 'enabled-runtime'
  | 'linked'
  | 'linked-runtime'
  | 'alias'
  | 'masked'
  | 'masked-runtime'
  | 'static'
  | 'indirect'
  | 'disabled'
  | 'generated'
  | 'transient';

interface UnitFileSummary {
  readonly name: UnitName;
  readonly state: UnitFileState | 'bad';
  readonly preset: 'enabled' | 'disabled' | 'ignored' | undefined;
}

class SystemdAnalyze {
  constructor(options: SystemdOptions);
  calendar(text: string, options?: CancelOptions): Promise<CalendarExpression>;
  elapses(
    expression: CalendarExpression,
    from: Temporal.Instant,
    count: number,
    options?: CancelOptions,
  ): Promise<readonly Temporal.Instant[]>;
  timespan(text: string, options?: CancelOptions): Promise<TimeSpanExpression>;
  timestamp(text: string, options?: CancelOptions): Promise<Temporal.Instant>;
  verify(
    runtimeScope: '--user' | '--system',
    { units, dropIns }: VerifyInput,
    options?: CancelOptions,
  ): Promise<readonly Problem[]>;
  security(
    file: UnitFile & { readonly name: ServiceName },
    options?: CancelOptions,
  ): Promise<SecurityReport>;
  conditions(
    checks: Pick<
      UnitKeys<ManagerKind>,
      Extract<keyof UnitKeys<ManagerKind>, `${'Condition' | 'Assert'}${string}`>
    >,
    options?: CancelOptions,
  ): Promise<boolean>;
  unitPaths(
    runtimeScope: '--user' | '--system' | '--global',
    options?: CancelOptions,
  ): Promise<readonly AbsolutePath[]>;
  unitFiles(
    runtimeScope: '--user' | '--system',
    options?: CancelOptions,
  ): Promise<UnitFileMap>;
  catConfig(name: string, options?: CancelOptions): Promise<string>;
  startup(
    runtimeScope: '--user' | '--system',
    options?: CancelOptions,
  ): Promise<readonly UnitStartup[]>;
  fileDescriptors(
    runtimeScope: '--user' | '--system',
    name: ServiceName,
    options?: CancelOptions,
  ): Promise<readonly Readonly<Record<string, unknown>>[]>;
  systemCalls(
    set: `@${string}`,
    options?: CancelOptions,
  ): Promise<readonly string[]>;
  fileSystems(
    set: `@${string}`,
    options?: CancelOptions,
  ): Promise<readonly string[]>;
  exitStatus(code: number, options?: CancelOptions): Promise<ExitStatus>;
}

interface VerifyInput {
  readonly units: readonly [UnitFile | UnitName, ...(UnitFile | UnitName)[]];
  readonly dropIns?: readonly DropIn[];
}

type Problem = { readonly message: string } & (
  | {
      readonly about: 'file';
      readonly file: string;
      readonly line: number;
    }
  | {
      readonly about: 'machine file';
      readonly file: AbsolutePath;
      readonly line: number;
    }
  | {
      readonly about: 'unit';
      readonly unit: UnitName;
    }
  | { readonly about: 'nothing' }
);

interface SecurityReport {
  readonly exposure: number;
  readonly checks: readonly SecurityCheck[];
}

type SecurityCheck = {
  readonly name: string;
  readonly description: string;
} & (
  | {
      readonly result: 'exposed';
      readonly exposure: number;
    }
  | { readonly result: 'safe' }
  | { readonly result: 'not-applicable' }
);

interface UnitFileMap {
  readonly ids: ReadonlyMap<UnitName, UnitNameTarget>;
  readonly aliases: ReadonlyMap<UnitName, readonly [UnitName, ...UnitName[]]>;
}

type UnitNameTarget =
  | {
      readonly kind: 'file';
      readonly path: AbsolutePath;
    }
  | {
      readonly kind: 'alias';
      readonly of: UnitName;
    };

interface UnitStartup {
  readonly name: UnitName;
  readonly activating: Temporal.Duration;
  readonly took: Temporal.Duration;
}

interface ExitStatus {
  readonly name: string;
  readonly status: number;
  readonly class: string;
}

class SystemdRun<C extends Connection = Connection> {
  readonly connection: C;
  constructor(connection: C, options: SystemdOptions);
  service(definition: TransientService, options?: RunOptions): Promise<void>;
  trigger(
    trigger: TransientTrigger,
    starts: TriggeredService | ServiceName,
    options?: RunOptions,
  ): Promise<void>;
  command(
    service: TransientService,
    ties: Extract<RunTies<C>, 'wait'>,
  ): readonly [program: string, ...args: string[]];
  command(
    service: PipedService,
    ties: Extract<RunTies<C>, 'pipes'>,
  ): readonly [program: string, ...args: string[]];
  command(
    service: TerminalService,
    ties: Extract<RunTies<C>, 'terminal'>,
  ): readonly [program: string, ...args: string[]];
  command(
    scope: TransientScope,
    ties: Extract<RunTies<C>, 'scope'>,
  ): readonly [program: string, ...args: string[]];
}

type RunOptions = StopOptions & { jobMode?: StartJobMode };

type RunTies<C extends Connection> =
  | 'wait'
  | ([C] extends [LocalConnection] ? 'pipes' | 'terminal' : never)
  | ([C] extends [OwnConnection] ? 'scope' : never);

/** No key takes a `Specified`. Each key is one that `systemd-analyze transient-settings` prints. `RefuseManualStart` and the seven keys that a reload loses are not there. */
interface TransientService {
  name: ServiceName;
  Unit?: { Description?: string, … };
  Service: {
    ExecStart: readonly [program: AbsolutePath, ...args: string[]];
    MemoryMax?: Size | Percent | 'infinity', …
  };
}
/** For `trigger()`. */
type TriggeredService = TransientService & {
  Unit?: { RefuseManualStart?: boolean };
};
interface TransientScope {
  name: ScopeName;
  Unit?: { Description?: string, … };
  Scope?: { MemoryMax?: Size | Percent | 'infinity', … };
  run: readonly [program: AbsolutePath, ...args: string[]];
}
/** Exactly one. No `Unit` in a timer and a path, and no `Accept: true` in a socket. */
type TransientTrigger =
  | { Timer: { OnActiveSec?: readonly [TimeSpan, ...TimeSpan[]], … } }
  | { Path: { PathExists?: readonly [AbsolutePath, ...AbsolutePath[]], … } }
  | { Socket: { Listen: Lines<ListenLines>, … } };

type PipedService = TransientService & {
  Service: {
    StandardInput?: never;
    StandardOutput?: never;
    StandardError?: never;
  };
};

type TerminalService = PipedService & {
  Service: { TTYPath?: never };
};

type MountConnection = readonly [runtimeScope: '--user'] | SystemConnection;
class SystemdMount {
  constructor(connection: MountConnection, options: SystemdOptions);
  readonly connection: MountConnection;
  mount(
    definition: {
      What: string;
      Where: AbsolutePath;
      Type?: string;
      Options?: string;
      automount?: { readonly idle: TimeSpan };
    },
    options?: CancelOptions & { noBlock?: true },
  ): Promise<void>;
  unmount(
    where: AbsolutePath,
    options?: CancelOptions & { noBlock?: true },
  ): Promise<void>;
}

class Busctl {
  readonly connection: Connection;
  constructor(connection: Connection, options: SystemdOptions);
  scope(
    definition: {
      name: ScopeName;
      pids: readonly [number, ...number[]];
      Description?: string;
      Slice?: SliceName;
    },
    options?: CancelOptions,
  ): Promise<void>;
}

interface UnitFile<M extends ManagerKind = ManagerKind> {
  readonly name: UnitFileName;
  readonly text: string;
  readonly manager: M;
}

interface DropInId {
  readonly unit: UnitName | UnitType;
  readonly name: `${string}.conf`;
}

interface DropIn<M extends ManagerKind = ManagerKind> extends DropInId {
  readonly text: string;
  readonly manager: M;
}

type ManagerKind = 'any' | 'system';

class ServiceFile<M extends ManagerKind> implements UnitFile<M> {
  constructor(definition: ServiceDefinition<M>);
}
class TimerFile<M extends ManagerKind> implements UnitFile<M> {
  constructor(definition: TimerDefinition<M>);
}
class SocketFile<M extends ManagerKind> implements UnitFile<M> {
  constructor(definition: SocketDefinition<M>);
}
class PathFile<M extends ManagerKind> implements UnitFile<M> {
  constructor(definition: PathDefinition<M>);
}
class TargetFile<M extends ManagerKind> implements UnitFile<M> {
  constructor(
    definition: CommonSections<M> & NoFailedState & { name: TargetName },
  );
}
class SliceFile<M extends ManagerKind> implements UnitFile<M> {
  constructor(
    definition: UntemplatedSections<M> &
      NeverFails & {
        name: SliceName;
        Slice?: { CPUWeight?: number | 'idle', … };
      },
  );
}
class MountFile<M extends ManagerKind> implements UnitFile<M> {
  constructor(definition: MountDefinition<M>);
}
class AutomountFile implements UnitFile<'system'> {
  constructor(definition: AutomountDefinition);
}
class SwapFile implements UnitFile<'system'> {
  constructor(definition: SwapDefinition);
}
class DeviceFile<M extends ManagerKind> implements UnitFile<M> {
  constructor(
    definition: UntemplatedSections<M> & NeverFails & { device: AbsolutePath },
  );
}

interface NoFailedState {
  Unit?: {
    FailureAction?: never;
    FailureActionExitStatus?: never;
    StartLimitIntervalSec?: never;
    StartLimitBurst?: never;
    StartLimitAction?: never;
  };
}
type NeverFails = NoFailedState & {
  Unit?: { OnFailure?: never; OnFailureJobMode?: never };
};

interface UntemplatedSections<M extends ManagerKind> {
  manager: M;
  Unit?: UnitSection<M>;
  Install?: InstallSection;
}

type CommonSections<M extends ManagerKind> =
  | UntemplatedSections<M>
  | (Omit<UntemplatedSections<M>, 'Install'> & {
      name: TemplateName;
      Install?: TemplateInstallSection;
    });

/** The keys of systemd.unit(5), such as Description, After and ConditionPathExists. */
interface UnitSection<M extends ManagerKind> { Description?: Text, … }
/** One of the first five is required. */
interface TemplateInstallSection {
  WantedBy?: …; RequiredBy?: …; UpheldBy?: …; Alias?: …; Also?: …;
  DefaultInstance?: string;
}
type InstallSection = TemplateInstallSection & { DefaultInstance?: never };
/** The keys of systemd.exec(5), systemd.kill(5) and ResourceKeys. */
interface ProcessKeys<M extends ManagerKind> { Environment?: Readonly<Record<string, Text>>, … }
/** The keys of systemd.resource-control(5). */
interface ResourceKeys<M extends ManagerKind> { MemoryMax?: Size | Percent | 'infinity', … }

type ServiceDefinition<M extends ManagerKind> = CommonSections<M> & {
  name: ServiceName;
  Service: ServiceSection<M>; // or, with a SuccessAction in Unit, no command
};
type ServiceSection<M extends ManagerKind> = ServiceKeys<M> & ServiceProcess;
/** The keys of systemd.service(5) and ProcessKeys that go with each Type. */
interface ServiceKeys<M extends ManagerKind> { RestartSec?: TimeSpan, … }
/** Type, ExecStart, and the keys that depend on Type. */
type ServiceProcess =
  | { Type: 'oneshot'; ExecStart: readonly [Command, ...Command[]], … }
  | { Type: 'oneshot'; ExecStart?: never; ExecStop: readonly [Command, ...Command[]]; RemainAfterExit: true, … }
  | { Type: 'simple' | 'exec' | 'notify' | 'notify-reload' | 'idle'; ExecStart: Command, … }
  | { Type: 'forking'; ExecStart: Command, … }
  | { Type: 'dbus'; BusName: Text; ExecStart: Command, … };
type TimerDefinition<M extends ManagerKind> = CommonSections<M> & {
  name: TimerName;
  Timer: TimerSection;
};
/** One or more of the `On…` keys. */
interface TimerSection {
  OnCalendar?: readonly [CalendarExpression, ...CalendarExpression[]];
  OnBootSec?: readonly [TimeSpan, ...TimeSpan[]];
  Unit?: UnitName<Exclude<UnitType, 'timer'>> | Specified;
  …
}
type SocketDefinition<M extends ManagerKind> = CommonSections<M> & {
  name: SocketName;
  Socket: SocketSection<M>;
};
type SocketSection<M extends ManagerKind> = { Listen: Lines<ListenLines>, … };
interface ListenLines {
  ListenStream: Path | SocketAddress;
  ListenDatagram: Path | SocketAddress;
  ListenSequentialPacket: Path | `@${string}`;
  ListenFIFO: Path;
  ListenNetlink: string;
  ListenSpecial: Path;
  ListenMessageQueue: AbsolutePath;
  ListenUSBFunction: Path;
}
type PathDefinition<M extends ManagerKind> = CommonSections<M> & {
  name: PathName;
  Path: { PathExists?: readonly [Path, ...Path[]], … }; // one or more to watch
};
type MountDefinition<M extends ManagerKind> = UntemplatedSections<M> & {
  Mount: { What: Text; Where: AbsolutePath; Type?: Text; Options?: Text, … };
};
type AutomountDefinition = Omit<UntemplatedSections<'system'>, 'manager'> & {
  Automount: { Where: AbsolutePath; TimeoutIdleSec?: TimeSpan, … };
};
type SwapDefinition = Omit<UntemplatedSections<'system'>, 'manager'> & {
  Swap: { What: AbsolutePath; Priority?: number; Options?: Text, … };
};

class DropInFile<
  U extends DropInId['unit'],
  M extends ManagerKind,
> implements DropIn<M> {
  readonly unit: U;
  readonly name: `${string}.conf`;
  readonly text: string;
  readonly manager: M;
  constructor(
    definition: DropInId & {
      unit: U;
      manager: M;
    } & NoInfer<DropInDefinition<U, M>>,
  );
}

/** The section of the type of `unit`, with an Override of each key. */
type DropInDefinition<U extends DropInId['unit'], M extends ManagerKind> = {
  unit: U;
  name: `${string}.conf`;
  manager: M;
  Unit?: Override<UnitSection<M>, 'Unit'>;
  Install?: Override<TemplateInstallSection, 'Install'>; // for one unit or a template
} & TypeSections<M>[…];
interface TypeSections<M extends ManagerKind> {
  service: { Service?: Override<ServiceKeys<M>, 'Service'> };
  … // one for each unit type
}
/** Some keys have no reset, some need a `then`, and a family has one key of its own that resets it, such as `Conditions`. */
type Override<S, Section> = {
  [K in keyof S]?: S[K] | { readonly reset: true; readonly then?: S[K] };
};

function specified(
  words: TemplateStringsArray,
  ...literals: readonly string[]
): Specified;
/** Specified, CalendarExpression and TimeSpanExpression are types only: `specified`, `calendar()` and `timespan()` give the values. */
class Specified {
  get text(): string;
}
class CalendarExpression {
  readonly normalized: string;
  get text(): string;
}
class TimeSpanExpression {
  readonly microseconds: bigint;
  get text(): string;
}

type Text = string | Specified;
type Path = AbsolutePath | Specified;

type TimeSpan =
  | number
  | `${number}${'us' | 'ms' | 's' | 'min' | 'h' | 'd' | 'w' | 'month' | 'y'}`
  | 'infinity'
  | TimeSpanExpression;

type FiniteTimeSpan = Exclude<TimeSpan, 'infinity'>;
type NanosecondSpan = TimeSpan | `${number}ns`;
type Size = number | `${number}${'K' | 'M' | 'G' | 'T' | 'P' | 'E'}`;
type Percent = `${number}%`;
type NumberRange = number | `${number}-${number}`;

type ResourceLimit<T> =
  | T
  | {
      readonly soft: T;
      readonly hard: T;
    };

/** A name such as 'SIGTERM', a number, or RTMIN+0 to RTMIN+30 and RTMAX-0 to RTMAX-30. */
type ProcessSignal = 'SIGTERM' | number | RealtimeSignal | …;
type RealtimeSignal = 'RTMIN+0' | 'RTMAX-0' | …;
/** '+0' to '+19' is a nice level. */
type NiceLimit = ResourceLimit<number | '+0' | …>;

type AllowOrDeny<T> =
  | readonly [T, ...T[]]
  | {
      readonly deny: readonly [T, ...T[]];
    };

type SystemCallFilter =
  | readonly [SystemCall, ...SystemCall[]]
  | { readonly deny: readonly [SystemCall | { call: SystemCall; error: ErrorName | 'kill' }, …] };

type AddressFamily = `AF_${string}`;

type Condition<T> =
  | T
  | {
      readonly value: T;
      readonly not?: true;
      readonly any?: true;
    };

type Compared<T> = {
  readonly is: '<' | '<=' | '=' | '!=' | '>=' | '>';
  readonly than: T;
};

type EmergencyAction<M extends ManagerKind> =
  | 'none'
  | 'exit'
  | 'exit-force'
  | (M extends 'system'
      ? | `${'reboot' | 'poweroff' | 'halt'}${'' | '-force' | '-immediate'}`
        | `${'soft-reboot' | 'kexec'}${'' | '-force'}`
      : never);

interface OptionalPath {
  readonly path: Path;
  readonly ignoreMissing: true;
}

interface NamespacePath {
  readonly path: Path;
  readonly ignoreMissing?: true;
  readonly inRoot?: true;
}

interface BindPath {
  readonly source: Path;
  readonly destination: Path;
  readonly ignoreMissing?: true;
  readonly recursive?: false;
}

interface Image {
  readonly source: Path;
  readonly destination?: Path;
  readonly ignoreMissing?: true;
  readonly options?: Readonly<Partial<Record<Partition, string>>>;
}

type Partition =
  'root' | 'usr' | 'home' | 'srv' | 'esp' | 'xbootldr' | 'tmp' | 'var';

interface TemporaryFileSystem {
  readonly path: Path;
  readonly options: string;
}

interface ExecDirectory {
  readonly path: Text;
  readonly symlink?: Text;
  readonly readOnly?: true;
}

interface ConfigurationFolder {
  readonly path: Text;
  readonly symlink?: never;
  readonly readOnly?: true;
}

type Credential =
  | string
  | {
      readonly id: string;
      readonly path: Path;
    };

interface OpenFile {
  readonly path: AbsolutePath;
  readonly name?: string;
  readonly mode?: 'read-only' | 'append' | 'truncate';
  readonly graceful?: true;
}

interface DeviceAccess {
  readonly device:
    AbsolutePath | `char-${string}` | `block-${string}` | 'char-*' | 'block-*';
  readonly access: 'r' | 'w' | 'm' | 'rw' | 'rm' | 'wm' | 'rwm';
}

interface DeviceValue<T> {
  readonly device: AbsolutePath;
  readonly value: T;
}

type AddressPrefix =
  | 'any'
  | 'localhost'
  | 'link-local'
  | 'multicast'
  | `${string}.${string}`
  | `${string}:${string}`;

type SocketBind =
  | 'any'
  | {
      readonly family?: 'ipv4' | 'ipv6';
      readonly protocol?: 'tcp' | 'udp';
      readonly ports?: number | `${number}-${number}`;
    };

type SocketAddress =
  | number
  | `${string}:${number}`
  | `[${string}]:${number}${'' | `%${string}`}`
  | `vsock:${string}:${number}`
  | `@${string}`;

interface NftSet {
  readonly source: 'cgroup' | 'user' | 'group';
  readonly family: 'arp' | 'bridge' | 'inet' | 'ip' | 'ip6' | 'netdev';
  readonly table: string;
  readonly set: string;
}

interface BpfProgram {
  readonly type: string;
  readonly path: AbsolutePath;
}

type DocumentationUri =
  `${'http' | 'https' | 'file' | 'info' | 'man'}:${string}`;

type Line<T> = {
  [K in keyof T]: {
    readonly [P in K]: T[P];
  } & {
    readonly [P in Exclude<keyof T, K>]?: never;
  };
}[keyof T];

type Lines<T> = readonly [Line<T>, ...Line<T>[]];

type ServiceInput =
  | 'null'
  | 'tty'
  | 'tty-force'
  | 'tty-fail'
  | 'tty-graceful'
  | 'socket'
  | `fd:${string}`
  | {
      readonly file: Path;
      readonly data?: never;
    }
  | {
      readonly data: Lines<StandardInputLines>;
      readonly file?: never;
    };

interface StandardInputLines {
  StandardInputText: Text;
  StandardInputData: Uint8Array;
}

type ServiceOutput =
  | 'inherit'
  | 'null'
  | 'tty'
  | 'journal'
  | 'kmsg'
  | 'journal+console'
  | 'kmsg+console'
  | 'socket'
  | `fd:${string}`
  | Line<{
      file: Path;
      append: Path;
      truncate: Path;
    }>;

type Command = readonly [program: Program, ...args: Word[]] | ExecCommand;
type Program = Path | { readonly search: string };

type Word =
  | Text
  | Line<{
      variable: string;
      variables: string;
    }>;

type ExecCommand = {
  readonly ignoreFailure?: true;
  readonly privileges?: 'full' | 'keep-user';
} & (
  | {
      readonly command: readonly [program: Program, ...args: Word[]];
      readonly argv0?: Text;
    }
  | {
      readonly shell: 'login' | 'plain';
      readonly script?: Text;
      readonly command?: never;
      readonly argv0?: never;
    }
);

type RestartAfterFailure =
  'on-failure' | 'on-abnormal' | 'on-watchdog' | 'on-abort';

function isAbsolutePath(path: string): path is AbsolutePath;

function instanceName<T extends UnitType>(
  template: TemplateName<T>,
  instance: string,
): UnitName<T>;

function pathUnitName<T extends UnitType>(
  path: AbsolutePath,
  type: T,
): UnitName<T>;

abstract class SystemdError extends Error {}
abstract class ProgramError extends SystemdError {
  readonly program:
    | 'systemctl'
    | 'systemd-run'
    | 'systemd-mount'
    | 'systemd-analyze'
    | 'loginctl'
    | 'busctl';
  readonly args: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}
class ProgramFailedError extends ProgramError {}
class ManagerUnavailableError extends ProgramError {}
class UnitNotFoundError extends ProgramError {
  readonly unit: UnitName;
}
class UnitMaskedError extends ProgramError {
  readonly unit: UnitName;
}
class UnitRefusedError extends ProgramError {
  readonly unit: UnitName;
  readonly loadError: string;
}
class SystemdUnavailableError extends SystemdError {}
class PermissionDeniedError extends SystemdError {}
class ClientSideInstallError extends SystemdError {
  readonly verb: string;
  readonly connection: Exclude<Connection, OwnConnection>;
}
class UnitLinkedError extends SystemdError {
  readonly unit: UnitFileName;
}
class UnitShadowedError extends SystemdError {
  readonly unit: UnitFileName;
  readonly by: AbsolutePath;
}
class DropInLinkedError extends SystemdError {
  readonly dropIn: DropInId;
  readonly path: string;
}
class DropInShadowedError extends SystemdError {
  readonly dropIn: DropInId;
  readonly by: AbsolutePath;
}
class CallerUnitError extends SystemdError {
  readonly unit: UnitName;
  readonly found: 'before the write' | 'after the reload' | 'in the queue';
}
class ProcessesNotMovedError extends SystemdError {
  readonly unit: ScopeName;
}
class InvalidExpressionError extends SystemdError {
  readonly text: string;
  readonly stderr: string;
}
```

## Documentation

- [Glossary](./CONTEXT.md): one meaning for each word of this package, and the words to avoid.
- [Copied code](./docs/copied-code.md): each copy of code in this package, as the Rule of Three asks.

**Decisions**

- [Root ADR 0019](../../../docs/adr/0019-linux-packages-share-one-folder-and-keep-their-names.md): Linux packages share one folder and keep their names.
- [ADR 0001](./docs/adr/0001-the-package-covers-the-whole-domain-of-systemd-with-no-first-version-and-gives-the-reason-for-each-part-that-stays-out.md): the package covers the whole domain of systemd, with no first version, and gives the reason for each part that stays out.
- [ADR 0002](./docs/adr/0002-systemctl-is-the-interface-and-busctl-only-moves-running-processes-into-a-scope.md): `systemctl` is the interface, and `busctl` only moves running processes into a scope.
- [ADR 0003](./docs/adr/0003-the-tables-of-systemd-write-the-keys-and-a-person-writes-one-row-for-each-kind-of-value.md): the tables of systemd write the keys, and a person writes one row for each kind of value.
- [ADR 0004](./docs/adr/0004-the-package-renders-the-unit-file-itself-and-each-string-is-literal.md): the package renders the unit file itself, and each string is literal.
- [ADR 0005](./docs/adr/0005-a-type-refuses-what-it-can-say-systemd-reports-what-it-reports-and-a-rangeerror-stops-a-value-that-systemd-would-lose-or-fail-on-without-naming-its-key.md): a type refuses what it can say, systemd reports what it reports, and a `RangeError` stops a value that systemd would lose or fail on without naming its key.
- [ADR 0006](./docs/adr/0006-the-order-of-lines-is-said-by-one-list-only-where-systemd-reads-it.md): the order of lines is said by one list, only where systemd reads it.
- [ADR 0007](./docs/adr/0007-the-class-manager-knows-no-unit-type-and-a-handles-type-says-which-connection-it-has.md): the class `Manager` knows no unit type, and a handle's type says which connection it has.
- [ADR 0008](./docs/adr/0008-only-the-local-managers-and-a-tree-of-unit-files-install-and-what-works-with-no-manager-takes-none.md): only the local managers and a tree of unit files install, and what works with no manager takes none.
- [ADR 0009](./docs/adr/0009-the-folder-of-a-users-unit-files-comes-from-the-running-manager.md): the folder of a user's unit files comes from the running manager.
- [ADR 0010](./docs/adr/0010-install-is-a-reconcile-with-a-lock-and-a-list-of-unfinished-units-that-reloads-restarts-once-and-enables-last.md): install is a reconcile with a lock and a list of unfinished units, that reloads, restarts once and enables last.
- [ADR 0011](./docs/adr/0011-the-install-section-in-the-files-text-decides-what-an-install-starts.md): the `[Install]` section in the file's text decides what an install starts.
- [ADR 0012](./docs/adr/0012-a-call-from-inside-a-unit-is-refused-when-it-could-stop-that-unit-and-asks-systemds-queue-whether-it-would-wait-for-it.md): a call from inside a unit is refused when it could stop that unit, and asks systemd's queue whether it would wait for it.
- [ADR 0013](./docs/adr/0013-a-tree-of-unit-files-cannot-lead-out-of-itself.md): a tree of unit files cannot lead out of itself.
- [ADR 0014](./docs/adr/0014-verify-gives-each-line-of-systemd-labelled-by-its-shape-and-is-no-step-of-an-install.md): `verify()` gives each line of systemd, labelled by its shape, and is no step of an install.
- [ADR 0015](./docs/adr/0015-state-with-wait-asks-again-on-the-packages-clock-because-systemctl-wait-of-259-loses-its-signal.md): `state()` with `wait` asks again on the package's clock, because `systemctl --wait` of 259 loses its signal.
- [ADR 0016](./docs/adr/0016-the-class-of-an-error-comes-from-what-the-manager-says-not-from-the-exit-code.md): the class of an error comes from what the manager says, not from the exit code.
- [ADR 0017](./docs/adr/0017-the-tests-run-a-real-systemd-in-a-container-that-no-exec-enters-before-systemd-is-up.md): the tests run a real systemd in a container that no `exec` enters before systemd is up.

## Development

| Command                           | What it does                                                                                                                        |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `npx nx run systemd:test`         | Builds the package and runs its tests. It needs Docker                                                                              |
| `npx nx run systemd:images`       | Builds the images of the test machines. Run it before the first test run on an engine, because a test counts the build in its limit |
| `npx nx run systemd:directives`   | Writes `src/directives.generated.ts` again. It needs Docker and the network                                                         |
| `npx nx run systemd:test-network` | Fails when that file is not what its sources give, or when a newer stable systemd gives other keys. It needs Docker and the network |

- Each test that asks systemd starts a container of its own, whose first process is a real systemd. It has no `--privileged`, and no test reaches a systemd of the machine. The tests need Docker Engine 28.0.0 or newer, because the container starts with `--security-opt writable-cgroups=true`. An older engine refuses the start.
- A test machine has a TTY, because systemd writes its status to the console. `startMachine()` waits for systemd's "Reached target Multi-User System" in the log of the container before its first command. A command that enters the container while systemd boots can leave the machine with no cgroup controllers, and then a limit such as `MemoryMax` cannot work.
- The image has an ssh server that does not start at boot, and no key. `src/connection.test.ts` makes the keys in its container and starts the server.
- `src/directives.generated.ts` has each key of a unit file, with its type and how its value is written. The directives script, [`scripts/directives.ts`](./scripts/directives.ts), reads 25 files of systemd at the tag `v263` and two at `v259`, each pinned by its SHA-256, and what the programs of systemd 263 print in the image of the tests. It stops for a function of systemd that it does not know.
- [`scripts/kinds.ts`](./scripts/kinds.ts) has the type of each kind of value and how it is written, and is the one part that a person decides. [`scripts/drift.ts`](./scripts/drift.ts) finds the keys that take no `%I`, from the source of systemd that hands them to the service with no escape.
- A machine with many CPUs needs more inotify instances than Linux gives a user by default. When the suite had 2,303 tests, about 250 test containers were alive at once on a machine with 32 CPUs. Each holds 5 inotify instances as root of the host and 3 as the user 1001, because the containers have no user namespace. With `fs.inotify.max_user_instances` at 1024, systemd of a new container failed with "Failed to create control group inotify object: Too many open files", or the container came up `degraded`: 17 of 2,303 tests failed. With 8192 all pass. A GitHub runner with 4 CPUs showed no such failure.
- Not proved yet: the tests on a Mac with Docker Desktop, which needs 4.39.0 or newer for that engine; and a test of a refusal by polkit, because the image has no polkitd. The refusals in the tests come from systemd itself.

`src/` has one file for each class: `service-file.ts` writes the file of a service, and `service.ts` is its handle. The files that more than one of them uses:

| File                                                             | What it holds                                                                         |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [`program.ts`](./src/program.ts), [`errors.ts`](./src/errors.ts) | How a program of systemd runs, and the error classes                                  |
| [`values.ts`](./src/values.ts), [`render.ts`](./src/render.ts)   | The types of the values, and the text of a unit file, with the values that it refuses |
| [`assignment.ts`](./src/assignment.ts)                           | The text of a key for `systemd-run` and `setProperties()`                             |
| [`unit-file.ts`](./src/unit-file.ts)                             | What the classes of the unit files share                                              |
| [`unit.ts`](./src/unit.ts), [`states.ts`](./src/states.ts)       | What the handles share                                                                |
| [`unit-directory.ts`](./src/unit-directory.ts)                   | A folder of unit files: what the two local managers and `UnitFileTree` share          |

`src/testing/` has the helpers of the tests:

| File                                                         | What it holds                                                                                                                                                   |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`Dockerfile`](./src/testing/Dockerfile)                     | The machine. It is built on Debian unstable for systemd 263, and on Ubuntu 26.04 for 259, each with the packages of 2026-12-18 from the snapshot of its archive |
| [`machine.ts`](./src/testing/machine.ts)                     | Builds the images, which stay on the engine as `zukhruf-systemd:<hash>`, starts a machine, and runs a program in it with the built package                      |
| [`unit-file-machine.ts`](./src/testing/unit-file-machine.ts) | What systemd says about the files of a test                                                                                                                     |
| [`handle-rows.ts`](./src/testing/handle-rows.ts)             | Runs a proof of a handle: the unit files that must be there, and a module that asserts                                                                          |
| [`wait-for.ts`](./src/testing/wait-for.ts)                   | `waitFor()` and `waitForState()` for a module that runs in a machine: they look again until a check holds, for a minute at most                                 |
| [`chroot.ts`](./src/testing/chroot.ts)                       | Makes a tree with a `systemctl` that runs in it                                                                                                                 |
