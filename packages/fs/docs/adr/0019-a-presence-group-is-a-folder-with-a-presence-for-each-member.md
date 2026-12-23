# A presence group is a folder with a presence for each member

Status: Accepted 2026-12-23 (#9684).

Decision-makers: Ezz, on 2026-12-23. On the build: "we don't mind building this", with the wish to know first whether it is general, whether it is part of the mutex, how Go and C# place it, and what else must move. On the scope: "All six". On the home: "if this is std package then we should make it so from day one and see if it is related functionality scattered in zukhruf or somewhere else and colocate it. if not then I agree with you", where the proposal was this package. The map of the code (below) found no other code that could move in.

A process that dies can leave something behind: a session record, a folder of drafts, a row that says "running". Another process must find out that the owner is gone, and only then clean up. **Group membership** is the standard term: processes join a named group, and others can ask who is still in it. Erlang ships it in its standard library as `pg`, ZooKeeper gives it directly through its ephemeral nodes, and Curator has it as `GroupMember`.

`Presence` ([ADR 0007](./0007-a-presence-is-a-file-lock-that-its-owner-holds-while-it-lives.md)) is one member. The group around it is written by hand in six places. ADR 0007 left it with its consumers at two places.

| Place                                                   | Who chooses the name     | What a member leaves                 |
| ------------------------------------------------------- | ------------------------ | ------------------------------------ |
| mutex, `SessionDirectory`                               | the store: its session   | a JSON record                        |
| git-hooks, `leaseInstall` and `isLeased`                | nobody: a random id      | nothing                              |
| elt-parquet, `DraftsFolder`                             | nobody: a random id      | a folder of drafts                   |
| elt-parquet, `PassesFolder`                             | nobody: a random id      | a row in SQLite                      |
| sqlite-notify, `ListenerPresenceFile`                   | the listener: its row id | a row in SQLite                      |
| pool, `CallerPresenceFile` (recorded copy of it, #6125) | the caller: its pipe     | the jobs that carry its pipe address |

Each place does the same four things. A member takes a `Presence` under a new name in one folder, and throws when another program holds that file. Others ask whether a name still runs, and a missing file means that it does not. Somebody deletes the files of the members that ended. The member deletes its own file when it leaves.

What differs is what a member leaves, and who may delete it, and when. That is the domain of each place, and it stays there.

## Decision

`@zukhruf/fs` exports `PresenceGroup`.

```ts
class PresenceGroup {
  /** The members have their files in `folder`, which the first join creates. */
  constructor(folder: string);

  /**
   * Joins as `name`, which no member had before. The member stays until it is
   * disposed, or until its process ends, however it ends.
   */
  join(name: string, options: { clock: Clock }): Promise<AsyncDisposable>;

  /** Whether the member `name` still runs. A name with no file does not. */
  has(name: string): boolean;

  /** The names of the members that still run. */
  members(): Promise<string[]>;

  /** Deletes the file of each member that ended, and never one that runs. */
  sweep(options: { clock: Clock }): Promise<void>;
}
```

A consumer then holds only its own domain:

```ts
const passes = new PresenceGroup('lake/_elt/passes');

// The process that works:
await using pass = await passes.join(name, { clock });

// Another process, for each row that says "running":
if (!passes.has(row.name)) recordAsFailed(row);
await passes.sweep({ clock });
```

- **The caller gives the name.** Three places have a name before they join, and a row or a message carries it. A place that has none passes `randomUUID()`.
- **A name is used once.** So a name that is not present belongs to a member that ended for good. `join` throws when another handle keeps the file locked.
- **`has` answers yes or no.** Each of the six places treats a missing file as an ended member, as rustc does.
- **The files are `<name>.presence`.** mutex, sqlite-notify and pool use that name today, so two releases on one machine still see each other. `members` and `sweep` read only these files, so a place can keep its records or folders beside them.
- **The order is the caller's.** Join before the leftover appears. To clean up, read which names ended, then delete their leftovers, then sweep.

## What moves

| Place         | After                                                                                                              |
| ------------- | ------------------------------------------------------------------------------------------------------------------ |
| elt-parquet   | `PassesFolder` goes. `DraftsFolder` keeps its folders of drafts and the rule that a pending draft stays.           |
| mutex         | `SessionDirectory` keeps the JSON record and the recovery. Its own wait loop goes (#6658).                         |
| git-hooks     | `leaseInstall` joins, and `isLeased` asks `members`. The prune by last use stays: it is a reference count. (#6658) |
| sqlite-notify | `ListenerPresenceFile` and `ListenerPresence` go.                                                                  |
| pool          | `CallerPresenceFile` and `CallerPresence` go, and #6125 closes.                                                    |

mutex's `CallerPresence` of its file-system store stays out. There, a missing file while the record names the caller is a fault, not an ended member.

## Considered Options

- **A `Mutex` of `@zukhruf/mutex`, with the name of the member as its key.** Ezz asked this on 2026-12-23. `isHeld(key)` gives the right answer: true while the owner runs, and false after a `SIGKILL` (probed with `LockFileStore`). But a mutex expects a few keys that come back, and here each key is new. It keeps the fencing counter of each key for ever: 20 runs that ended well left 20 files, and a killed one left 3. It has no list and no cleanup. It is also built on this knowledge: `SessionDirectory` is inside its socket store, so that place cannot use it, and sqlite-notify, pool and git-hooks do not depend on it.
- **`SingleFlight`.** It joins callers that ask for the same work, and gives all of them one result. Here no two members share a name or a result.
- **A mutex on the connection or the table, so that no two members run at once.** Then the next holder knows that every earlier run is dead, as `soleWriter` of elt-sqlite assumes. But two loads, listeners or snapshots may run at the same time by design, and this would make them wait.
- **`join` makes the name.** A name could then never come twice. But a pipe address and a session id exist before the join, so three places would need a second name and a table between the two.
- **One list that also deletes the ended files** (Nix, `findTempRoots`). One method less, but a question that also deletes surprises its caller, and sqlite-notify and elt-parquet ask about one name, not about all.
- **A list of the ended members.** No leader has a public one. The caller knows its leftovers, and asks `has` for each.
- **A payload for each member** (Curator). Only mutex has one, and it needs an atomic write of its own.
- **`sweep` also deletes the leftovers.** It would need a callback for each kind of leftover, and elt-parquet must keep some of them.
- **Inside `@zukhruf/mutex`.** Curator, Erlang and etcd keep membership apart from their locks, and in Erlang's words `pg` needs no lock. Only Consul, whose whole client is one package, has both. The mutex's own socket store needs the group, so the group must be below it.
- **A package of its own, `@zukhruf/membership`.** For it: the concept has a standard name, `FileLock` is used without a `Presence` in seven files, and root ADR 0001 says that two concepts that exist without each other are two packages. Against it: a map of seven repositories found the question "does the owner still run" in 18 places, and only the six places above are copies that can merge. Four are the Docker form, which has its home in `@zukhruf/docker-lease` and `@zukhruf/docker-reaper`. Two take a database lock in the transaction that writes their row (`failEnded` of elt-postgresql and elt-sqlserver). One assumes that nobody else runs, four guess from a time on rows of their own, and one is `CallerPresence` of the mutex, which stays out (above). So the package would hold `Presence` and this class, and each of its five users would keep its dependency on this package. A third place over a database, or one API over files and databases, asks this question again. Orleans and Hangfire have such an API, as a part of their engine.
- **`Presence` moves too.** It stays here, beside `FileLock`, as FreeBSD's libutil has `pidfile` beside `flopen` (ADR 0007).

## Precedent

| Leader                    | Join                                         | Ask or list                    | Clean up                                               |
| ------------------------- | -------------------------------------------- | ------------------------------ | ------------------------------------------------------ |
| Curator `GroupMember`     | `new GroupMember(client, path, id)`, `start` | `getCurrentMembers`: live only | the server, when the session ends                      |
| Consul `Session`          | `Create`                                     | `Info(id)`, `List`: live only  | the server                                             |
| rustc incremental session | a lock file, then the session folder         | private                        | takes the lock without a wait, then deletes the folder |
| Nix temporary roots       | one locked file for each process             | `findTempRoots`                | deletes each file whose lock is free                   |
| systemd-tmpfiles          | `flock` on the folder                        | none                           | skips what is locked                                   |

Sources, at pinned commits: the research report `live-owner-directory` of 2026-12-23, and for the first line [GroupMember.java](https://github.com/apache/curator/blob/0d09f025051f3a4def75bdeb472b0e7a20a0b12b/curator-recipes/src/main/java/org/apache/curator/framework/recipes/nodes/GroupMember.java#L43-L132).
