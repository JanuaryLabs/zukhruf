# A tree of unit files cannot lead out of itself

Tests changed on 2026-12-29 (#11961): of the tests that this document names, these stay: "a symlink that leads out of the tree rejects each call and nothing outside changes, and one inside the tree is followed", "a verb of UnitFiles rejects when a folder that systemctl writes leads out of the tree, and nothing outside changes", "a folder of dependencies that is a symlink rejects an install, out of the tree and inside it", "a folder that systemctl only reads rejects each call when a symlink leads it out of the tree or in a circle", "--global with no root installs for each user of the machine, and only root may" in `src/unit-file-tree.test.ts`. The others are deleted. No test shows any more the limits of a tree on the number of symlinks. The test of the local managers is back since 2026-12-30 (#11966): "each call rejects with ELOOP when the folder of the unit files is behind more than 40 symlinks" in `src/local-manager.test.ts`, as root on 263.

Status: Accepted 2026-12-25 (backlog #10186).

Decision-makers: the session of #10186.

A tree is the root of a system that does not run. `UnitFileTree` changes the unit files there with `systemctl --root=` and with its own file calls. A symlink in a tree starts at the root of the tree, but a program that does not know this root follows an absolute symlink into the running machine. `systemctl` does so in part, and does not say it. Probes put an absolute symlink to a folder outside of the tree at the place of a folder of units, or of a `.wants` folder:

| What `systemctl --root=` did                         | systemd 259                            | systemd 263          |
| ---------------------------------------------------- | -------------------------------------- | -------------------- |
| `enable`, `mask` and `set-default`                   | Wrote outside of the tree, exit code 0 | Wrote below the root |
| `revert`                                             | Deleted drop-ins outside, exit code 0  | The same as 259      |
| `enable` of a unit that only the running machine has | Made a symlink to it in the tree       | The same as 259      |

The number of symlinks is a second problem. Each program stops after some number of them, and the numbers differ:

- The kernel follows 40 symlinks in one path. When something disturbs its fast lookup, it starts again and keeps the count. So it can refuse a path of 21 to 40 symlinks now and then.
- systemd 259 follows 31 symlinks in one path. `disable` goes through a folder twice, because a symlink that `enable` made there points at a unit file in the same folder. With N symlinks in front of the folder, that path has 2N + 1 symlinks, so N is at most 15.
- systemd 263 counts the names in the path and in each target, and stops after 128. So it has no exact number of symlinks.

With 16 symlinks in front of the folder and another unit enabled there, `uninstall()` of an enabled unit on systemd 259 removed the symlink of that unit, and then rejected. The file stayed. `systemctl` said "Refusing to operate on linked unit file", which does not name the cause.

## Decision

Each call of `UnitFileTree` that reads or writes files, and so each verb of `UnitFiles` on a tree, first follows the symlinks of all the folders where `systemctl --root=` looks for units. When one of them breaks a rule, the call rejects with a `RangeError` before anything changes.

| What the call finds                                                      | Written folder | Read folder  |
| ------------------------------------------------------------------------ | -------------- | ------------ |
| An absolute symlink, or a relative one that leaves the tree              | `RangeError`   | `RangeError` |
| A circle of symlinks                                                     | `RangeError`   | `RangeError` |
| More than 15 symlinks in the path of the folder                          | `RangeError`   | `RangeError` |
| A symlink that points at nothing                                         | `RangeError`   | Right        |
| A `*.wants`, `*.requires` or `*.upholds` in the folder that is a symlink | `RangeError`   | Right        |
| A relative symlink that stays in the tree                                | Right          | Right        |

- **The rule is the same for both versions of systemd.** A write into the running machine on one of them is enough.
- **The list of the folders is by hand.** It is `SEARCHED` in `src/unit-file-tree.ts`, in the order of `lookup_paths_init()` of systemd. A test compares it with the folders that `systemd-analyze unit-paths` prints for the running machine.
- **The limit of 15 is for the whole path.** 8 symlinks in the path of `etc` and 8 more below it are 16. The symlinks in the path of the root itself do not count.
- **A circle and a long chain are two results with two messages.** One is `The symlinks at "/etc" go in a circle`. The other is `The folder "/etc/systemd/system" in the tree is behind more than 15 symlinks`.
- **The walk itself stops after 40 symlinks, as the kernel does.** This bound is what counts for the symlink of a unit file. A symlink that leads to `/dev/null` through 40 symlinks is a mask, and through 41 it is not. The limit of 15 is for a folder, not for a name. For an `uninstall()`, a symlink of a unit file that is not followed counts as no file, also for a local manager, and the call can remove it (see Consequences). An install rejects with `UnitLinkedError` for one in its own folder, and with `UnitShadowedError` for one in a folder that systemd reads first.
- **A refusal of the kernel is not "nothing is there".** An `lstat` that fails with `ELOOP` rejects, because the error comes from the folders in front of the name. Before, the look for a mask or for a file said `nothing`.
- **One case of `ELOOP` still means that no drop-in is there.** When a folder `<unit>.d` is a symlink and the kernel refuses the path through it, as for a circle, it hides no drop-in. systemd reads none there either. An install of a drop-in into such a folder rejects with `DropInLinkedError`.

The local managers have no limit of their own. They work on the running machine, where the kernel follows the same symlinks for Node.js and for the manager. Behind more than 40 symlinks, their calls reject with the kernel's `ELOOP`. A test shows it for six calls, as root and as a user, on systemd 263 and 259: `src/local-manager.test.ts`, "each call rejects with ELOOP when the folder of the unit files is behind more than 40 symlinks".

## Considered Options

- **Try first, as other calls of the package do.** The trial is not safe: it is `systemctl` changing the running machine, and it exits with 0. For a long chain, the trial is an `uninstall()` that stops in the middle, and the same call fails again.
- **A rule for each version of systemd.** 263 also deletes outside of the tree with `revert`, and reads there. A tree that is right on one version and wrong on the other is also a trap.
- **Ask systemd for the folders.** It prints none for a root: `systemd-analyze unit-paths` refuses `--root=`, and so does `systemctl show`.
- **Refuse a symlink to nothing in a read folder too.** A tree can have `usr/local` as a symlink to a folder that is not there yet. `systemctl` only reads there, so nothing is lost.
- **Follow a `.wants` folder that is a relative symlink inside the tree.** An install does not find an old symlink of an instance there, so a template with a new `[Install]` section kept the old one.
- **A limit of 40, as before.** The kernel follows 40, but systemd 259 does not. Calls started that `systemctl` could not finish. A chain of 41 symlinks was also called a circle, which it was not.
- **No limit, only that of the kernel.** The same calls start and fail. Also, a path can grow with no circle, when each symlink names the one before it twice, so the walk needs a bound.
- **A second limit for systemd 263.** It counts names, not symlinks, so no number of symlinks is exact. The package passes the error of `systemctl` on.
- **One check before each call, with 15 symlinks for both versions.** This option was selected. 15 is the largest number at which each call resolved on both versions, with short targets. It is also below 20, the length that the kernel never refused in the probes, which leaves room for symlinks in the path of the root.

## Consequences

- A tree with an absolute `/etc/systemd/system` does not work, also when the target is in the tree. Make the symlink relative.
- With short targets, a folder of a tree behind 16 to 40 symlinks worked on systemd 263, but for a rare refusal of the kernel. With targets of 7 names, `uninstall()` beside an enabled unit failed there at each of these lengths that a probe ran. On 259 such a folder worked while no other unit of the folder was enabled. Now both versions refuse it.
- With the root `/`, and with `--global` and no root, an absolute symlink is followed. `systemctl` and Node.js read the same path there.
- 15 is not safe for each tree on systemd 263. With targets of 7 names, `uninstall()` beside an enabled unit failed there from 10 symlinks. The error is a `ProgramFailedError` with the words of `systemctl`.
- 15 is right for the symlinks that `enable` makes. A symlink that somebody made to an alias in the same folder can go through the folder three times. By the count, that leaves 9 symlinks on 259. This is read, not run.
- On systemd 259, `uninstall()` of a `SystemManager` fails when `/etc/systemd/system` is behind more than 15 symlinks and another unit of that folder is enabled. The error has the words "Refusing to operate on linked unit file", and the file stays. No check of the package stops this.
- **`uninstall()` can remove a symlink of one of its names that is somebody else's** (zukhruf #11075). Probes ran on systemd 263 and 259, as root and as a user, for a local manager and a tree. The unit was installed in the folder that stays, and a symlink of its name was in the folder in `/run`:
  - One that points at itself was removed.
  - A mask behind 41 symlinks was removed by a local manager on both versions, and in a tree on 259. In a tree on 263 it stayed, but the call rejected once with "is masked", and a second call resolved.
  - A mask behind 35 or 40 symlinks stayed. But in a tree on 259, a call with a second unit rejected each time with "Refusing to operate on linked unit file", and the files stayed.
- A symlink that points at itself can also make `uninstall()` reject, with "Refusing to operate on linked unit file". Probes saw this on both versions, as root and as a user:
  - At a name of the call, in the folder of the call of a local manager. The symlink stays. In a tree, the call resolves.
  - At a name of a call with `runtime`, in the folder that stays. With a local manager, the file in `/run` stays. In a tree, a call with one name rejects after it removed that file, and a second call resolves. A call with two names rejects each time, and the files stay.
  - At another name in the folder of the call. In a tree, `systemctl disable` removes the symlink of the unit before it refuses, and the file stays. The same call finishes when the symlink that points at itself is gone.
- A first rule left each symlink that is not followed alone. It was not kept: in a tree, an uninstall of a service and its timer then rejected each time when the name of one of them was a symlink to itself in the other folder.
- The check comes before the act, and nothing locks a tree. Somebody who changes a symlink between the two is not seen.
- When systemd adds a folder, `SEARCHED` needs it too.
- Not proved:
  - A tree on a real loop device, or in a mounted disk image.
  - What an uninstall of a local manager does when the kernel refuses a path of 21 to 40 symlinks, as it does now and then. The package reads that as no file too, and a mask as a plain symlink (read in the code, not run).
  - The limits of a `UserManager`. The probes ran a `SystemManager`.

## Confirmation

The tests run in a container on systemd 263 and 259, but for those of the last group. The ones about a tree with a root of its own run as root and as a user who owns the tree. All are in `src/unit-file-tree.test.ts`. The file passed with 107 of 107 tests in one run after the limit of 15 was built.

- Out of the tree:
  - "a symlink that leads out of the tree rejects each call and nothing outside changes, and one inside the tree is followed"
  - "a verb of UnitFiles rejects when a folder that systemctl writes leads out of the tree, and nothing outside changes"
  - "a folder of dependencies that is a symlink rejects an install, out of the tree and inside it"
  - "a symlink whose target is not there on this machine is no missing folder, and a circle of symlinks rejects too"
- Read folders:
  - "a folder that systemctl only reads rejects each call when a symlink leads it out of the tree or in a circle"
  - "a folder that systemctl only reads can be behind a symlink inside the tree or to nothing, and a folder of dependencies in it can be a symlink"
- The list, and the root `/`:
  - "a tree knows each folder that systemd searches, in its order"
  - "--global with no root installs for each user of the machine, and only root may", where `/etc/systemd/user` is an absolute symlink
- The limits:
  - "a folder behind more than 15 symlinks rejects each call before anything changes, and one behind 15 is followed": nine calls at 16 symlinks, at 41, at 8 and 8, at 16 in a read folder, and at 16 from a read folder to nothing
  - "a symlink of a unit is read in the terms of the tree: a mask, an empty file, and another name of the same file": also a mask behind 40 and behind 41 symlinks
- Refusals of the kernel, with no container:
  - "a look at a.service rejects when the kernel refuses the path of its folder, and says file when it does not", and the same for a mask, a circle and a name that is not there
  - "a look at a drop-in rejects when the kernel refuses the path of its folder"
  - "a folder of drop-ins that is a circle hides no drop-in, and none is written there"

Mutants:

- The rules for symlinks and the list of folders, before the limit of 15: two kinds of mutant are counted here, 25 in all. 24 were caught at first, and the last one after a new test case.
  - 14 each leave one folder out of `SEARCHED`. They cover 12 different folders, because three of them leave out `etc/systemd/system.attached`, each against another test. All 14 were caught.
  - 11 each turn off one refusal, or a part of it. They leave out the check in `systemctl()`, the check in `installedDropIns()`, the whole check of a read folder, the circle in a read folder, the loop over the folders of dependencies, the suffix `.upholds`, an absolute symlink, a `..` at the root of the tree, a symlink that leads out before the last name of the path, a symlink to nothing, and the limit of 40. 10 were caught. The one without the limit of 40 survived, and a chain of 41 symlinks then caught it.
- The limits, when they were built: 11 of 11 were caught. They are no limit of 15, a limit of 14 and of 16, a walk that stops at 39 and at 41, a long chain named a circle, a circle named a long chain, `ELOOP` read as nothing for an `lstat`, `ELOOP` passed on for a `stat`, and two for a `<unit>.d` that is a circle.
- The final code, on 2026-12-25: 85 mutants of the tree, the folders of unit files and the disk image. Many of them are the ones above again. 83 were caught at first. One more, a chain of 16 symlinks that ends at nothing and is not counted, was caught after a new test case. The last one survives. It counts a name whose `stat` the kernel refused as a unit file. The package reads such a name as no file, which is the defect of zukhruf #11075, and no test reaches that case.

Measurements:

- Writes and reads outside of the tree: one run of each probe as root on systemd 263 and one on 259. `revert` ran with `etc/systemd/system.control`, `run/systemd/system.control` and `run/systemd/transient` as the symlink, and deleted outside of the tree in each case on both versions.
- The length of a chain, with short targets, one or two runs of each length on each version. In a tree with another unit enabled, `installed()`, `install()`, `uninstall()` and `installDropIns()` resolved at 2, 6 to 10 and 15 symlinks on both versions. At 16 to 20, `uninstall()` rejected on 259 and resolved on 263. A `SystemManager` gave the same answers for `install()` and `uninstall()`.
- The kernel 6.18.66, 40,000 reads of a file at each length. While another process mounted and unmounted, it refused 0 at 20 symlinks, 12 at 21, 21 at 30 and 26 at 40. In a quiet moment, it refused none at 20, 21, 30 and 40. In another run, it refused all 40,000 at 41.

Sources:

- The kernel, `fs/namei.c` of v6.18: [`reserve_stack()`](https://github.com/torvalds/linux/blob/v6.18/fs/namei.c#L1876-L1879) counts the symlinks of the whole path. [`filename_lookup()`](https://github.com/torvalds/linux/blob/v6.18/fs/namei.c#L2703-L2709) and [`do_filp_open()`](https://github.com/torvalds/linux/blob/v6.18/fs/namei.c#L4160-L4165) start the walk again with the same count.
- systemd 259: `CHASE_MAX` is 32 ([`src/basic/chase.h`, line 37](https://github.com/systemd/systemd/blob/v259/src/basic/chase.h#L37)), and `chase()` refuses the symlink that brings its count to 0 ([`src/basic/chase.c`, lines 453 to 456](https://github.com/systemd/systemd/blob/v259/src/basic/chase.c#L453-L456)). `disable` follows each symlink of the folder with it ([`src/shared/install.c`, line 734](https://github.com/systemd/systemd/blob/v259/src/shared/install.c#L734)), and the words for each `ELOOP` are "Refusing to operate on linked unit file" ([line 424](https://github.com/systemd/systemd/blob/v259/src/shared/install.c#L424-L427)).
- systemd 263: `CHASE_MAX` is 128 ([`src/basic/chase.h`, line 52](https://github.com/systemd/systemd/blob/v263/src/basic/chase.h#L52)), and it counts each step of the walk ([`src/basic/chase.c`, lines 562 to 571](https://github.com/systemd/systemd/blob/v263/src/basic/chase.c#L562-L571)).
- Writes: `create_symlink()` of 263 follows the new path from the root of the tree ([`src/shared/install.c`, line 814](https://github.com/systemd/systemd/blob/v263/src/shared/install.c#L814)). That of 259 calls `symlink()` on the plain path ([line 582](https://github.com/systemd/systemd/blob/v259/src/shared/install.c#L582)). `revert` removes the plain path on both ([v263, line 3908](https://github.com/systemd/systemd/blob/v263/src/shared/install.c#L3908), [v259, line 2701](https://github.com/systemd/systemd/blob/v259/src/shared/install.c#L2701)).
- The folders: `lookup_paths_init()` in `src/libsystemd/sd-path/path-lookup.c` ([v263, line 522](https://github.com/systemd/systemd/blob/v263/src/libsystemd/sd-path/path-lookup.c#L522), [v259, line 398](https://github.com/systemd/systemd/blob/v259/src/libsystemd/sd-path/path-lookup.c#L398)).

The whole test target ran on 2026-12-26 on the source of zukhruf 2a5df6b5f, on one Linux machine with 32 cores that other work loaded: 2,280 tests in 46 files, and all passed. The run on all cores took 6 min 46 s (load average 11 at its start and 84 at its end). A second run, with the test processes pinned to four cores (`taskset -c 0-3`), took 16 min 53 s (load average 84 at its start and 32 at its end). The containers of the tests were not pinned and used all cores, so this is not the time of a machine with four cores.
