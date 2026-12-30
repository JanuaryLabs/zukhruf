# A change inside a shared container is undone by a command that its owner records first

Status: Accepted 2026-12-22 (backlog #5785), as part of the paper that Ezz approved for the build. Built.

Decision-makers: the session of 2026-12-22. It takes over the database records of [testing ADR 0032](https://github.com/JanuaryLabs/zukhruf/blob/705926f4d0c1f793cd61012de3be677f74182dcb/packages/testing/docs/adr/0032-a-database-records-itself-before-it-is-created-and-the-reaper-drops-only-the-databases-that-its-run-recorded.md).

A test process creates a database in a Postgres that it shares. When the process is killed, the database stays, because the container lives on. The reaper of `@zukhruf/testing` knows how to drop a database of Postgres, MySQL, MariaDB and SQL Server, so its script imports the code of those four.

## Decision

1. The owner records an undo step on the engine before it makes the change: a volume with the id of the container and the command. The volume has a name, because `docker volume prune` removes each volume without one.
2. The reaper runs the command in the container, and removes the step when the command succeeded or the container is gone.
3. A step whose command fails is tried again as ADR 0002 says. When it still fails after the 10 minutes of the reaper, its volume stays, and the next reaper on the engine starts a new one for that owner. A step whose container is paused stays. A stopped container that stays on the engine, so one without `AutoRemove`, can run no command, but it can start again with the change in it. So its reaper leaves the step at once and ends, and the step names no orphan while the container is stopped. The next reaper on the engine undoes the change once the container runs again, or removes the step once the container is gone. Before 2026-12-29 such a step kept a reaper for 10 minutes, and each next reaper on the engine started another one (#10449). The steps of one container run one after the other, the last one first.
4. A folder of the engine's host is a step too: a volume with its path. The reaper runs it after the containers of the owner are gone. Docker adds no mount to a container that runs, so the reaper starts a helper of its own image with `AutoRemove` that mounts the parent of the folder and removes the folder. When root cannot remove all, it makes the folders writable and tries again. It never changes the mode of a file, because a file with a hard link has the same mode at its other place. The mount of the parent is not recursive, so what is mounted in the folder is detached and keeps its content. A parent or a folder that is gone counts as done. The disposal of the step does the same, and does not wait for the containers of the owner. Probed on devbox: content of mode 000 that root owns was gone in 213 ms, and the helper followed no link.
5. The package reads no meaning in the command. A credential stays in the environment of the container; the command reads it there, so no label holds it.

## Considered Options

- **A kind for each database, as today.** Each new kind changes the reaper.
- **The step after the change.** A process that is killed between the two leaves the change.
- **A folder through `undoIn` in a container that mounts it.** That container would end with its owner, before the step can run.

## Consequences

- The command must succeed also when the change never happened, for example `dropdb --if-exists`.
- A command that hangs is not ended, because the end of `docker exec` does not end its process. Each reaper of its owner leaves one such process in the container. An owner has one reaper at a time, and each works for up to 10 minutes.
- An argument of 128 KiB or more rejects with a `RangeError` before the step is recorded. Linux starts no program with it, so the reaper could never run that step. Linux limits the sum of the arguments too: 16 of the longest ones failed. The package does not check the sum, because that limit depends on the container.
- A path that starts with a drive letter is one of a Windows host, whatever the platform of the process, because the host of the engine can be another machine. Nothing ran on Windows yet (#2753).
- A folder that is not absolute, that is a root, that is a UNC path, or whose path has a zero byte or a CR LF rejects with a `RangeError` before the step is recorded. The shell of the reaper drops the first, and `docker run --mount` turns the second into a line break, so the reaper would remove another folder.
- Two that remove one folder at the same moment, such as two disposals of a step, can meet at the name of the helper. One of them then rejects, and the step stays until the next try.
- Anyone who can create a volume on the engine can give the reaper a command. That one can already run any container there.
