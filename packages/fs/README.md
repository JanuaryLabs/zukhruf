# @zukhruf/fs

Helpers that write files, a lock on a file that the kernel frees when its holder dies, a presence that tells other processes that its owner still runs, a stamp that tells that a file changed, a file system that reads a folder on the disk, and a reader of ranges of an open file. A reader never sees a part of a write. `@zukhruf/mutex` uses them for its lock files, `@zukhruf/fencing` for its fencing counters, and `@zukhruf/election` for the claim and the epoch of each election. `@zukhruf/single-flight` claims a `FileLock` through `@zukhruf/election` for its election. It also holds a `FileLock` of its own for each key, in the file `execution-locks/<SHA-256 of the key>.lock`, and it never deletes these files ([key-locks.ts](../single-flight/src/key-lock/key-locks.ts)).

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/fs
```

```ts
import { FileLock, atomicWrite, durableWrite } from '@zukhruf/fs';
```

## Replace a file in one step

A write that changes a file in place can stop halfway. Then a reader sees a part of the old content and a part of the new content. `atomicWrite` fills a draft beside the path, and then moves the draft over the path with one rename. A reader sees the old content or the new content.

```ts
import { atomicWrite } from '@zukhruf/fs';

await atomicWrite('/var/lib/app/queue', 'first\nsecond\n', {
  clock: globalThis,
});
```

## Make the replacement durable

After a rename, the operating system can keep the new content in memory for some time. A power loss in that time can bring back the old content. `durableWrite` replaces the file in one step, like `atomicWrite`. It returns only after the new content and the rename are on the disk:

1. It writes the draft and syncs the draft to the disk.
2. It moves the draft over the path.
3. It syncs the directory, because the rename is a change of the directory.

```ts
import { durableWrite } from '@zukhruf/fs';

await durableWrite('/var/lib/app/counter', '42', { clock: globalThis });
```

Use `durableWrite` when a value must never go back after a crash, for example a counter that gives out fencing tokens. A counter that goes back gives the same token two times.

The sync of the directory is `syncDirectory`: see the next section for what it does on Windows and on a file system that refuses it.

## Make a change of a directory durable

A file created, renamed, linked or removed in a directory changes the directory. After the change, the operating system can keep the directory in memory for some time, and a power loss in that time can undo the change. `syncDirectory` puts the entries of the directory on the disk:

```ts
import { link } from 'node:fs/promises';

import { syncDirectory } from '@zukhruf/fs';

await link('/var/lib/app/files/.pending-1', '/var/lib/app/files/3f2a…');
await syncDirectory('/var/lib/app/files');
```

`durableWrite` already does this after its rename. Call `syncDirectory` yourself when you change a directory in another way, for example with a link or a removal, or when you create a directory: then sync its parent too.

The path must be a directory. A path to a file rejects with `ENOTDIR`, and a missing path rejects with `ENOENT`.

On Windows, `syncDirectory` does nothing. Windows can sync a file only through a handle that may write, and Node opens a directory only for reading. Some file systems refuse a sync of a directory with `EINVAL` or `ENOTSUP`. In these cases, the change is as durable as that system makes it. Each other error of the sync reaches the caller.

## Write bytes, and set the mode of the file

`atomicWrite` and `durableWrite` take the same arguments:

```ts
atomicWrite(path: string, content: string | Uint8Array, options: { clock: Clock; mode?: number })
durableWrite(path: string, content: string | Uint8Array, options: { clock: Clock; mode?: number })
```

`clock` is the clock that the waits of the write run on. Give `globalThis` in production, and a fake clock in a test. A write waits only on Windows, between two tries of a rename, or of a removal of its draft, that Windows refuses for now (see "Try again while Windows refuses a file for a moment"). `Clock` is the type of `@zukhruf/async`.

The content is a string or bytes. A `Buffer` is a `Uint8Array`, so a `Buffer` is bytes too. The write puts the bytes at the path with no change.

`mode` sets the POSIX file mode of the new file, for example `0o600` for a file that only its owner can read. The file gets that mode, whatever the process umask takes away: the write sets `mode` on the draft with `chmod` too, as write-file-atomic 5.0.1 does (#4444, `src/replace-in-one-step.test.ts`). The write sets `mode` on the draft before the rename, because the rename keeps the mode of the draft. Thus the file at the path never has a different mode, not even for a moment. When you do not give `mode`, the file gets the mode that `writeFile` gives a new file, and the umask applies. A write never keeps the mode of the file that it replaces.

```ts
import { randomBytes } from 'node:crypto';

import { atomicWrite } from '@zukhruf/fs';

await atomicWrite('/var/lib/app/key', randomBytes(32), {
  clock: globalThis,
  mode: 0o600,
});
```

On Windows, a file has no POSIX mode. Node.js uses only the write bit of `mode` there, to make the file read-only.

## Replace a file with a stream, or with the output of another tool

`atomicWrite` takes the whole content at once. A `PendingFile` gives you the path of the draft, and you write the draft yourself: with a stream, with a library that takes a file name, or with a child process. `replace()` then moves the draft over the path with one rename. Readers see the old file until then, so you can also write a file from the rows of the file that it replaces:

```ts title="compact.ts"
import { createReadStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

import { PendingFile } from '@zukhruf/fs';

const path = process.argv[2];

async function* withoutEmptyLines() {
  for await (const line of createInterface({ input: createReadStream(path) }))
    if (line !== '') yield `${line}\n`;
}

await using pending = new PendingFile(path, { clock: globalThis });
await writeFile(pending.draft, withoutEmptyLines());
await pending.replace();
```

- When the write or `replace()` fails, the end of the `await using` block removes the draft, and the file at the path stays as it was. After `replace()`, the disposal leaves the new file.
- The disposal never rejects, so the error of your write reaches you. When the removal fails too, for example in a folder that became read-only, the draft stays, and the process gets a `PendingFileWarning` that names it (see "Errors").
- `replace()` rejects with the error of the rename: `ENOENT` when nobody wrote the draft, and on Linux and macOS `EISDIR` when a folder is at the path.
- One `PendingFile` can replace its path again: write the draft again, then call `replace()` again. A second `replace()` with no new draft rejects with `ENOENT`.
- `clock` runs the waits of `replace()` and of the disposal. They wait only on Windows, between two tries of a rename or a removal that Windows refuses for now.
- To set the mode of the file, set it on the draft: the rename keeps it.
- The new file does not survive a power loss: the rename can reach the disk before the content does. Use `durableWrite` for a value that must survive one. When the process stops before the disposal, the draft stays beside the path.

See [ADR 0024](./docs/adr/0024-a-pending-file-replaces-a-path-once-its-caller-wrote-the-draft.md).

## Create a file only when it is absent

`createExclusive` creates the file when no file is at the path, and returns `true`. When a file is there, it changes nothing and returns `false`. It fills a draft first and then links the draft to the path. Thus the file is never empty: a reader of the new file sees all of its content.

```ts
import { createExclusive } from '@zukhruf/fs';

const created = await createExclusive('/var/lib/app/job.lock', 'pid 4242', {
  clock: globalThis,
});
if (!created) console.log('Another process holds the job.');
```

## A failed write leaves no draft

When a write fails, it removes its draft. Thus failed writes do not fill the directory with drafts. The file at the path keeps its old content.

`atomicWrite` and `durableWrite` reject with the error of the write, also when the removal of the draft fails after it. Then the draft stays, and the process gets a `PendingFileWarning` (`src/pending-file.test.ts`).

When `createExclusive` fails and the removal of its draft fails too, it rejects with a `SuppressedError`: `suppressed` is the failure of the create, and `error` is the failure of the removal. When it finds that no draft is there, it rejects with the failure of the create alone, for example `EROFS` on a read-only file system. When the create succeeds or finds a file, a failed removal does not change its answer: the process gets a warning, and the draft stays. A draft has a unique name, so it never blocks a later create.

## Keep room for the name of the draft

A draft has the name of the path plus `draftSuffixLength` characters. Most file systems limit a file name to 255 bytes. A caller that makes long file names, for example from user keys, keeps `draftSuffixLength` characters of room. Otherwise the name of the draft is too long, and the write fails with `ENAMETOOLONG`.

## Name a file after any key

A caller can keep one file for each key, for example one lock file for each lock key. The caller must make a file name from the key. A key can hold `/`, be `.` or `..`, or be too long for a file name. `safeFileName(key, longestSuffix)` gives a name that is one path segment. The name plus `longestSuffix` more characters fits in 255 characters, the longest file name of most file systems.

```ts
import { join } from 'node:path';

import { createExclusive, draftSuffixLength, safeFileName } from '@zukhruf/fs';

const name = safeFileName('orders/2026', '.lock'.length + draftSuffixLength);
await createExclusive(join('/var/lib/app/locks', `${name}.lock`), 'pid 4242', {
  clock: globalThis,
});
// The file is orders%2F2026.lock
```

- A key that fits gets its URI encoding, with each `.` as `%2E`. Thus a name is never `.` or `..`. The name of `job.lock` is `job%2Elock`, so it is never the name of `job` plus the suffix `.lock`.
- The encoding also encodes each uppercase letter. The names of `Sync`, `sync` and `SYNC` are `%53ync`, `sync` and `%53%59%4E%43`. APFS and NTFS compare file names without case. On these file systems too, each key gets its own file, as on Linux.
- Windows refuses `*` in a file name, so the encoding encodes each `*` as `%2A`. Windows also gives some names to devices: `con`, `prn`, `aux`, `nul`, `com0` to `com9` and `lpt0` to `lpt9`. Such a name stays a device name after a suffix, for example `con.lock`. When the encoding of a key is a device name, its first letter is encoded too. The name of `con` is `%63on`. Other names do not change: the name of `console` is `console`.
- A key that does not fit, or that is not well-formed Unicode, gets a hashed name: the first 32 characters of its encoding, `%%`, and the SHA-256 of its UTF-16 code units in hex. A hashed name has at most 98 characters. An encoding never holds `%%`, so a hashed name is never the name of a key that fits.

## Try again while Windows refuses a file for a moment

Windows refuses a file for a moment while a delete of it is in progress, or while another program holds it open with no sharing, for example a virus scanner. The error codes are `EPERM`, `EACCES`, and `EBUSY`. A real permission error also has `EPERM` or `EACCES`. `patiently` runs an operation again while Windows refuses the file, for up to 1 second. After that, the error reaches the caller. On other systems, `patiently` runs the operation one time.

```ts
import { readFile } from 'node:fs/promises';

import { patiently } from '@zukhruf/fs';

const content = await patiently(
  () => readFile('/var/lib/app/job.lock', 'utf8'),
  { clock: globalThis },
);
```

Each wait between two tries runs on the clock that you give. The 1 second is a time on that clock too. A test gives a fake clock and moves the time, so that the test does not wait. See [ADR 0005](./docs/adr/0005-a-write-waits-on-the-clock-that-the-caller-gives.md).

Each write of this package, and `replace()` of a `PendingFile`, uses `patiently` for its rename or link, and for the removal of its draft, with the clock that you gave it.

## Lock a file

A process can die while it holds a lock. When the lock is a file that is present, for example a file from `createExclusive`, the file stays after the process dies. Then the lock stays until somebody deletes the file. A `FileLock` is a lock that the kernel holds. When the process of the holder stops, however it stops, the kernel frees the lock at once.

Node.js has no `flock`. Thus a `FileLock` is an exclusive SQLite transaction on the file. SQLite is part of Node.js (`node:sqlite`). `FileLock` opens the file with `open` of `@zukhruf/sqlite-open`.

```ts
import { FileLock } from '@zukhruf/fs';

using lock = FileLock.open('/var/lib/app/job.lock');
if (lock.tryLock()) {
  try {
    await runJob();
  } finally {
    lock.unlock();
  }
} else {
  console.log('Another process holds the job.');
}
```

- `FileLock.open(path)` opens the file. When no file is at the path, it creates an empty file. It takes no lock.
- `tryLock()` takes the lock and returns `true`. When another handle holds the lock or is about to get it, it returns `false` at once. It never waits for a holder: to wait, try again after a pause. Of the processes that try a free lock at one instant, one gets it ([ADR 0022](./docs/adr/0022-the-reserved-lock-elects-one-of-the-handles-that-try-a-file-lock-at-one-instant.md)). Two handles in one process exclude each other too.
- The handle that gets the lock first waits for the reads of the file that are open, for example a `check` of another process. The wait blocks the event loop, for about 100 ms at most. When a read stays open for longer, for example in a process that is stopped, `tryLock()` returns `false`, and nobody holds the lock.
- When the file has other content, `tryLock()` throws. Only an empty file or a SQLite database can be a file lock.
- When the process can read the file but not write it, `tryLock()` throws the `DeniedError` of `@zukhruf/sqlite-open`. SQLite opens such a file read-only, and a read-only handle takes no lock that keeps other processes out ([ADR 0008](./docs/adr/0008-a-file-lock-refuses-a-file-that-its-process-cannot-write.md)).
- `unlock()` lets the lock go. The handle stays open, and it can lock again.
- A disposal closes the handle. A lock that the handle holds goes with it. A second disposal does nothing.
- A held lock stays held when nothing refers to its handle any more. Only `unlock()`, a disposal, or the end of the process lets it go.

`FileLock.check(path)` tells if a handle holds the lock now. It returns `'locked'`, `'unlocked'`, or `'missing'` when no file is at the path. It reads the file one time and never creates it. A `tryLock()` at that moment waits for the read to end. The answer can be old when you use it. It can also be `'unlocked'` for a moment while another handle is about to get the lock, so do not use it to confirm a `false` of `tryLock()`. Other faults, for example a directory at the path, throw.

Obey these rules:

- Open the file only through `FileLock`. On Unix, the lock is a POSIX record lock of the process. When the process closes any other descriptor of the file, the kernel drops the lock and gives no error.
- Do not delete the file while processes use it. A new file at the path has no lock, so a second process can lock it while the first one holds the old file.
- Use `assertLocalDirectory` first. Other machines do not see the lock reliably on a network file system.

The journal of the transaction is in memory, so a holder that dies leaves no `<path>-journal` file. Other programs can hold an exclusive SQLite transaction on the same file in the default journal mode. Such a transaction and a `FileLock` exclude each other. A journal file that such a program leaves is deleted by the next `tryLock()`.

## Tell other processes that an owner still runs

A **presence** tells other processes that its owner still runs. The owner holds the file lock of a file of its own while it lives. Another process checks the file: a held lock means that the owner runs, also when it is frozen. A free lock means that the owner stopped, also after `SIGKILL`. A process id cannot tell this, because a process id is used again, and a zombie process still answers `kill(pid, 0)`. The names come from FreeBSD `pidfile(3)` ([ADR 0007](./docs/adr/0007-a-presence-is-a-file-lock-that-its-owner-holds-while-it-lives.md)).

```ts
import { Presence } from '@zukhruf/fs';

// The owner: before its record appears.
const presence = await Presence.open(`/var/lib/app/${id}.presence`, {
  clock: globalThis,
});
if (!presence) throw new Error('Another program opened the presence file.');
// ... it writes its record, and works.
// It removes its record, then:
await presence.remove({ clock: globalThis });

// Another process, which found the record:
if (Presence.check(`/var/lib/app/${id}.presence`) !== 'present') {
  // The owner stopped. It removes the record, then the file of the presence.
  await Presence.removeIfEnded(`/var/lib/app/${id}.presence`, {
    clock: globalThis,
  });
}
```

| Call                                      | What happens underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Presence.tryOpen(path)`                  | `FileLock.open(path)` and `tryLock()`. `undefined` at once when another owner or a deleter holds the lock, and after about 100 ms when a read of the file stays open. When a deleter removed the file meanwhile, the lock is on a file that no reader finds: it opens the new file and tries again.                                                                                                                                                                                                                                                                           |
| `Presence.open(path, { clock })`          | `tryOpen`, tried again on `clock` for at most 1 second: a deleter holds the lock for a moment, and a read of the file can stay open. The presence once it takes the lock. After 1 second, `undefined` while `check` answers `'present'`: an owner holds the file. Otherwise it rejects: the file is free, but another process kept a read of it open, for example a process that is stopped.                                                                                                                                                                                  |
| `Presence.check(path)`                    | `FileLock.check(path)`: `'locked'` is `'present'`, `'unlocked'` is `'ended'`, and `'missing'` stays `'missing'`. It never creates the file and never takes the lock.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `Presence.removeIfEnded(path, { clock })` | It opens the file as the SQLite URI `file:<path>?mode=rw`, which never creates it, and tries the lock. With the lock it deletes the file as `remove` does: `'removed'`. It deletes only when the path still names the file that it locked: the `FileStamp` before the open and after the lock is the same. When it does not get the lock, `check` tells why: `'present'` is an owner or another deleter, and `'ended'` is a read of the file that stays open. It waits that out on `clock` for at most 1 second, and then it rejects. `'missing'` when the file is not there. |
| `presence.remove({ clock })`              | On Unix: it deletes the file, then frees the lock, as `pidfile_remove(3)` does. On Windows: it frees the lock, then deletes the file; a refusal while another handle holds the lock leaves the file to it, and a refusal for a moment is tried again for 1 second (`patiently`).                                                                                                                                                                                                                                                                                              |
| `presence[Symbol.dispose]()`              | It frees the lock and keeps the file, as `pidfile_close(3)` does. A second disposal does nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Obey these rules:

- Delete the file of another owner only with `removeIfEnded`. A deleter that locks the file with `tryOpen` creates it again when it is gone.
- Take a presence with `open`. A deleter of another process holds the file for a moment, and `tryOpen` returns `undefined` for it as for an owner (#6437).
- Give each owner a path of its own, for example with a random id in the name. A presence is not a lock that owners share. For a lock that many processes take, use `FileLock`.
- Take the presence before the owner's record appears. Remove it only after the record is gone. Thus a record whose presence ended belongs to an owner that stopped.
- Decide what `'missing'` means for your records: a fault, an owner that moved on, or a record of an older release. The package cannot know it.
- A check, an open or a `removeIfEnded` in the owner's own process is safe. The check answers `'present'`, the open returns `undefined`, `removeIfEnded` resolves `'present'`, and the lock stays (`src/presence.test.ts`). Open the file only through `Presence`: a descriptor of `node:fs`, or of a second SQLite library, drops the lock on Unix when it closes.

`Presence` has no error class of its own. The faults of `FileLock` reach the caller, for example the `DeniedError` of a file that the process cannot write, and `remove` rejects with the error of the delete when the delete still fails after 1 second. `open` and `removeIfEnded` reject when a read of the file by another process kept the lock from them for 1 second.

## Know which members of a group still run

A process that dies can leave something behind: a folder of drafts, or a row that says "running". Another process must learn that the owner is gone before it cleans up. A **presence group** is a folder with a presence for each member. A member joins with a name, and other processes ask if that name still runs ([ADR 0019](./docs/adr/0019-a-presence-group-is-a-folder-with-a-presence-for-each-member.md)).

```ts title="group.ts"
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PresenceGroup } from '@zukhruf/fs';

const workers = new PresenceGroup(join(tmpdir(), 'app-workers'));

// The process that works: it joins before it leaves anything behind.
const name = randomUUID();
{
  await using _worker = await workers.join(name, { clock: globalThis });
  console.log(workers.has(name), await workers.members()); // true, [ name ]
}

// Another process, for a name that a row or a message carries:
if (!workers.has(name)) console.log('The worker ended.'); // The worker ended.
await workers.sweep({ clock: globalThis });
```

| Call                        | What happens underneath                                                                                                                                                                                                                                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `new PresenceGroup(folder)` | It keeps the path of the folder. It reads and makes nothing.                                                                                                                                                                                                                                                             |
| `join(name, { clock })`     | It makes the folder when it is absent, then calls `Presence.open` for `<folder>/<name>.presence`. It rejects when another handle still holds that file after 1 second on `clock`, and the error names the file. The disposal of the member is `presence.remove`, which deletes the file. A second disposal does nothing. |
| `has(name)`                 | `Presence.check` of the file of the name. `true` only for `'present'`: a missing file is a member that ended.                                                                                                                                                                                                            |
| `members()`                 | It lists the folder and gives each name for which `has` is `true`, in no fixed order. `[]` when the folder is not there.                                                                                                                                                                                                 |
| `sweep({ clock })`          | It lists the folder and calls `Presence.removeIfEnded` for each name, one after the other. It keeps each member that runs, and it rejects at the first file that it cannot delete. It does nothing when the folder is not there.                                                                                         |

Obey these rules:

- Use a name one time. Then a name that does not run belongs to a member that ended for good. When you have no name, use `randomUUID()`.
- Do not use two names that differ only in case. APFS and NTFS give them one file.
- Join before the member leaves anything behind. To clean up, ask which names ended, delete what they left, then sweep.
- You can keep other files and folders in the folder. `members` and `sweep` read only the files `<name>.presence`.
- A name must be the name of one file. `join` and `has` refuse each other name with a `TypeError`: an empty name, `.`, `..`, a name with a `/`, a NUL or a lone surrogate, and a name longer than 246 bytes. On Windows they also refuse the characters that Windows does not permit in a file name.

## Refuse a network directory

A lock that a file or SQLite holds works between the processes of one machine. On a network file system, for example NFS or SMB, other machines do not see that lock reliably. `assertLocalDirectory(directory)` rejects with `NetworkDirectoryError` when the directory is on a network file system. A directory that does not exist yet gets the result of its nearest parent that exists.

```ts
import { NetworkDirectoryError, assertLocalDirectory } from '@zukhruf/fs';

try {
  await assertLocalDirectory('/mnt/shared/locks');
} catch (error) {
  if (error instanceof NetworkDirectoryError) console.log(error.fileSystem); // 'NFS'
  throw error;
}
```

- On Linux, the check reads the file system type with `statfs`. FUSE counts as local.
- On Windows, a UNC path, for example `\\server\share`, is a network directory.
- On macOS, each directory counts as local, because macOS gives no stable file system type.
- When `statfs` fails, the check does not reject. The directory is used as if the check did not exist.

`@zukhruf/mutex` and `@zukhruf/single-flight` give this same `NetworkDirectoryError` class. A catch with `instanceof` works for each of them.

## Tell that a file changed

A program that watches a file reads it again after each write. A read of the whole file on each check costs too much, and a file-change event can come late or not at all. Git has the same problem for each file in a working tree. Git compares the stat data of the file with the stat data that it kept: when they are equal, the file did not change. A `FileStamp` is that stat data.

```ts
import { FileStamp } from '@zukhruf/fs';

const before = await FileStamp.read('/var/lib/app/store.json');
// ... later
const now = await FileStamp.read('/var/lib/app/store.json');
if (!now.equals(before)) console.log('The store changed. Read it again.');
```

- A file stamp holds the device, the inode, the size, the time of the last write and the time of the last change of the file. Each time is to the nanosecond.
- A write changes the stamp. This is also true when the writer gives back the old write time, as `rsync -t` and `tar` do, because the kernel sets the time of the change. The writer cannot set that time.
- A new file at the path changes the stamp, also with the same size and write time. A program that replaces its file with a rename makes a new file.
- A missing file has a stamp of its own. Two missing stamps of one path are equal. When the file comes back, the stamp changes.
- A path through a file, for example `file/store`, is missing too (`ENOTDIR`).
- Each other error of `stat` reaches the caller, for example `EACCES` for a folder that the process may not search. A file that the process may not see is not a missing file.
- `modifiedAt` is the time of the last write. It is `undefined` for a missing file.
- `FileStamp.read(path)` reads the stamp. `FileStamp.readSync(path)` reads it and blocks.
- `toString()` gives the stamp as text, so that you can keep it.

`FileStamps` holds the stamps of several files that change together, for example a database and its journal, or the files of one store. A write of any file changes the whole. A missing file is a part of it.

```ts
import { FileStamps } from '@zukhruf/fs';

const stamps = await FileStamps.read([
  '/var/lib/app/History',
  '/var/lib/app/History-journal',
]);
console.log(stamps.modifiedAt); // the newest write of the files that are present
```

`modifiedAt` of `FileStamps` is the newest write of the files that are present. It is `undefined` when no file is present.

No package on npm does this job. [ADR 0004](./docs/adr/0004-a-file-stamp-is-the-stat-data-that-git-compares.md) tells why each candidate failed.

## Make a temporary directory

`new TemporaryFiles().directory(prefix)` makes an empty directory in `os.tmpdir()`. Its name starts with `prefix`. The handle has `path` and `cleanup`. Disposal removes the directory and all that it holds.

```ts
import { join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';

await using scratch = await new TemporaryFiles().directory('report-');
await writeReport(join(scratch.path, 'report.json'));
```

`directorySync(prefix)` does the same for code that cannot wait, such as a synchronous `Symbol.dispose`. Its handle is `Disposable`, so it goes with `using`.

`path` is the real path: the acquisition resolves symbolic links. On macOS, `os.tmpdir()` is below `/var`, and `/var` is a link to `/private/var`. git, a child process and a bind mount give the resolved path. Thus code can compare their output with `path` directly.

On Windows, a process that still holds a file open stops its removal for a short time. Thus disposal retries the removal on `EBUSY`, `EMFILE`, `ENFILE`, `ENOTEMPTY` and `EPERM`. It retries 8 times, and it waits 50 ms longer before each retry: 50 + 100 + … + 400 = 1.8 s at most. A removal that does not fail does not wait. When the last retry fails, disposal rejects (or, for `directorySync`, throws) with the error. Node's own `mkdtempDisposable` does not retry, and it gives the path as you wrote it.

`parent` is the directory that holds the new directory. The default is `os.tmpdir()`. Give a parent on the disk of a file that you rename out of the directory, because a rename across two disks fails with `EXDEV`. A Unix socket path has a limit of 104 bytes on macOS and 108 bytes on Linux. On macOS, the real path of `os.tmpdir()` uses 56 of them. Thus give a short parent, such as `/tmp`, for a socket. Node resolves a package from the parent directories of the file that imports it. Thus give a parent in the repository when a file in the directory imports a package of the repository. For that parent, create a folder only for these directories, such as `/.test-workspaces`, and add it to `.gitignore`. Nx reads each file that is not ignored: a file in the folder of a project becomes a part of that project, and `nx` commands failed with `ENOENT` when a test removed a directory during the read (#3754). Each test makes the folder with `mkdir(parent, { recursive: true })` before it asks for the directory, because `directory()` rejects with `ENOENT` when the parent is missing, and git does not keep an empty folder for a fresh clone or for CI.

`files` writes files into the new directory before the acquisition resolves: a record of a relative path, with `/` between its folders, to its content, a string or bytes. Go writes a tree to disk the same way, with `os.CopyFS` ([ADR 0009](./docs/adr/0009-a-temporary-directory-writes-the-files-of-a-record-and-a-path-is-valid-as-go-fs-validpath-says.md)).

```ts
await using workspace = await new TemporaryFiles().directory('lint-', {
  files: { 'nx.json': '{}', 'src/api.ts': 'export {};\n' },
});
```

- A path is valid as `fs.ValidPath` of Go says: relative, with no empty, `.` or `..` element and no lone surrogate. Only `.` differs: Go accepts it, and it is no file. Thus `../x`, `/x`, `./a`, `a//b`, `a/` and `a\uD800` are refused. On Windows a `\\` or a `:` is refused too, as `filepath.Localize` of Go does.
- A refused path rejects (`directorySync` throws) a `TypeError` with the code `ERR_INVALID_ARG_VALUE` that names the path, before anything is made, also in `parent`.
- A write that fails removes the directory with the same retries as disposal, so nothing is left.
- The record holds files. A folder is made for each file; an empty folder and a symbolic link are not in the record.

[ADR 0006](./docs/adr/0006-a-temporary-directory-retries-its-removal-and-gives-its-real-path.md) records why the directory retries its removal and gives its real path. [Root ADR 0006](../../docs/adr/0006-production-code-and-tests-make-a-temporary-directory-with-temporaryfiles-of-zukhruf-fs.md) records why production code uses it too, and why it has a synchronous form.

## Read the files of a pinned tree

An evaluation reads its data from files: a test collection, or the rows of a dataset. The files are in a folder on the disk. A **file system** opens a file by its name, lists the entries of a folder, and names the bytes that it holds with a **snapshot**. Make the file system once. Then give it to each reader of a file of it, and record its snapshot beside the result.

```ts
import { DirFileSystem, readFile } from '@zukhruf/fs';

const backlog = new DirFileSystem('apps/agent-backlog/data/agent-backlog');
const card = await readFile(backlog, 'README.md', 'utf8');
console.log(await backlog.snapshot());
// h1:<base64 of Go's directory hash of every file of the folder>
```

- `open(name)` gives Node's `FileHandle`, opened for reading. It reads a whole file (`readFile('utf8')`), its lines (`readLines()`), a stream (`readableWebStream()`), or bytes at a position (`read`); a parquet reader takes a `RandomAccessFile` over it (see "Read ranges of an open file"). Close it with `await using` ([ADR 0012](./docs/adr/0012-a-file-system-opens-a-file-by-its-name-and-gives-nodes-filehandle-as-gos-fs-fs-opens-an-fs-file.md)).
- `readFile(fileSystem, name)` gives the bytes of a whole file as a `Buffer`, and `readFile(fileSystem, name, encoding)` its text, as `readFile` of `node:fs/promises` does. It opens the file with `open`, reads it to the end and closes it, as Go's `fs.ReadFile` does. It rejects as `open` does.
- The root is the path of a folder, and `.` is the working directory. `new DirFileSystem('')` throws a `TypeError`, so a download that printed no folder never reads the working directory.
- A name is relative, with `/` between its folders, and valid as `fs.ValidPath` of Go says, except that `.`, the root, is no name of a file. A path of `TemporaryFiles` has the same rule. Thus no name leaves the root. `isValidName` gives the part of this rule that is the same on every system (see "Check a name").
- A name with no file rejects with `FileNotFoundError`. A snapshot rejects with it too: its `path` is `.` when the root is no folder, and the name of the link when a symbolic link under the root points at no file. Catch the class; no method asks first whether a file exists ([ADR 0013](./docs/adr/0013-a-missing-file-is-a-filenotfounderror-that-open-rejects-with.md)).
- The snapshot of a `DirFileSystem` is `dirhash.HashDir(root, "", dirhash.Hash1)` of Go, the `h1:` of `go.sum`: the base64 of the sha256 of the lines `<sha256 hex>  <name>\n`, one for each file under the root, in the byte order of the names. A file that no reader opens, such as a README, changes it too. The snapshot reads every file again, so a write between a read and the snapshot goes unseen. A file whose size or modification time changes while the snapshot reads it makes `snapshot` reject with a `DOMException` whose name is `NotReadableError` and whose `path` is the path of the file: take the snapshot again when nothing writes in the folder ([ADR 0015](./docs/adr/0015-a-snapshot-names-the-bytes-of-a-whole-file-system.md)).
- A host that keeps results keys them by the snapshot and by the part of the tree that it declares, such as the split of a test collection. Another split of the same tree is then another key.

### Read a Hugging Face repository at a commit

The package has no Hub client. Download the files with the `hf` CLI of Python's huggingface_hub at a commit, and read the folder that it prints with a `DirFileSystem` ([ADR 0018](./docs/adr/0018-a-hugging-face-repository-is-read-through-the-hf-cli-into-a-folder.md)):

```sh
scifact=$(hf download mteb/scifact --repo-type dataset \
  --revision d56462d0e63a25450459c4f213e49ffdb866f7f9 \
  --include 'queries.jsonl' --include 'corpus.jsonl' --include 'qrels/*' \
  --format quiet)
node read.ts "$scifact"
```

```ts title="read.ts"
import { DirFileSystem } from '@zukhruf/fs';

const scifact = new DirFileSystem(process.argv[2]);
await using queries = await scifact.open('queries.jsonl');
```

- `--revision` is the 40-character commit. A branch or a tag moves, so a rerun would read other bytes. In an Nx target, the rule `zukhruf/no-unpinned-hf-download` of `@zukhruf/eslint` reports an `hf download` whose `--revision` is not a full lowercase commit.
- `--include` takes one glob each time, and a file that no glob names is not downloaded. Give `--include` once for each glob: a word after the glob is read as a file name, and `hf` then ignores every `--include` (huggingface_hub 2.7.0).
- With `--format quiet`, `hf download` prints one line: the folder of the commit in the cache of huggingface_hub, `<HF cache>/hub/datasets--mteb--scifact/snapshots/<commit>`. The folder holds only files of the repository, each a link to its blob, and the snapshot hashes the bytes that a link points at, so two downloads of the same files at the commit give the same snapshot. huggingface_hub locks each file that it downloads, so processes can share the cache.
- The cache has one folder for each commit, and it holds every file of the commit that any download on the machine brought. A download with more globs adds its files to the folder, and the snapshot changes with them.
- `--local-dir <folder>` also writes `.cache/huggingface/download/<name>.metadata`, with the time of the download, into the folder: give it only for a folder that nothing takes a snapshot of.
- A name that no download of the commit brought, because the commit lacks it or no `--include` names it, is no file in the folder: `open` rejects with `FileNotFoundError`, whose `cause` is `ENOENT`. A refused token or a down server fails `hf download`, before the host reads.

### The same concepts in other systems

| Concept                                  | Other systems                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A file system that opens a file          | Go [`io/fs.FS`](https://pkg.go.dev/io/fs#FS) `Open(name) (fs.File, error)`; .NET `IFileProvider` with `IFileInfo.CreateReadStream()` (`IFileInfo.cs:49` of dotnet/runtime); Python fsspec `AbstractFileSystem.open`; ML.NET `IMultiStreamSource.Open`                                                                                                          |
| A folder as a file system                | Go [`os.DirFS`](https://pkg.go.dev/os#DirFS); fsspec `DirFileSystem`; .NET `PhysicalFileProvider`                                                                                                                                                                                                                                                              |
| A Hub repository at a commit in a folder | `hf download <repo> --revision <commit> --format quiet` of huggingface_hub, which is `snapshot_download` with `allow_patterns` and prints the folder of the commit in its cache; `hf_hub_download` gives the path of one file in it                                                                                                                            |
| A hash of a tree of files                | Go [`dirhash.Hash1`](https://pkg.go.dev/golang.org/x/mod/sumdb/dirhash#Hash1), the `h1:` of `go.sum`; npm's `integrity`; `ir_datasets` `expected_md5`; the commit of a git repository                                                                                                                                                                          |
| A whole file read from a file system     | Go [`fs.ReadFile`](https://pkg.go.dev/io/fs#ReadFile) `ReadFile(fsys, name) ([]byte, error)`; fsspec `AbstractFileSystem.cat_file`; Node `readFile` of `node:fs/promises` on the disk                                                                                                                                                                          |
| A missing file                           | Go `fs.ErrNotExist`; Git `is_missing_file_error`; Node `ENOENT`; huggingface_hub `EntryNotFoundError`; .NET `IFileInfo.Exists` false                                                                                                                                                                                                                           |
| A listing of a folder                    | Go [`fs.ReadDirFS`](https://pkg.go.dev/io/fs#ReadDirFS) `ReadDir(name) ([]DirEntry, error)`; fsspec `AbstractFileSystem.ls`; `listFiles` of `@huggingface/hub`                                                                                                                                                                                                 |
| A group whose members others can list    | Erlang [`pg`](https://www.erlang.org/doc/apps/kernel/pg.html) `join` and `get_members`; Curator [`GroupMember`](https://github.com/apache/curator/blob/0d09f025051f3a4def75bdeb472b0e7a20a0b12b/curator-recipes/src/main/java/org/apache/curator/framework/recipes/nodes/GroupMember.java#L43-L132) `getCurrentMembers`, over the ephemeral nodes of ZooKeeper |
| A walk of a folder                       | Go [`fs.WalkDir`](https://pkg.go.dev/io/fs#WalkDir), which also gives the folder itself and lets the caller skip a folder; fsspec `AbstractFileSystem.walk`; Node `fs.readdir` with `recursive`, which goes into each link to a folder                                                                                                                         |
| A reader of ranges of an open file       | hyparquet [`AsyncBuffer`](https://github.com/hyparam/hyparquet/blob/v1.35.2/src/types.d.ts#L134-L137); Go [`io.SectionReader`](https://pkg.go.dev/io#SectionReader); .NET [`RandomAccess.Read`](https://learn.microsoft.com/dotnet/api/system.io.randomaccess.read)                                                                                            |
| A file that ends before a range          | Go [`io.ErrUnexpectedEOF`](https://pkg.go.dev/io#ErrUnexpectedEOF); .NET `EndOfStreamException`                                                                                                                                                                                                                                                                |
| A glob over a file system                | fsspec `AbstractFileSystem.glob`, which Hugging Face `datasets` resolves `data_files` with; Go [`fs.Glob`](https://pkg.go.dev/io/fs#Glob); Node [`path.matchesGlob`](https://nodejs.org/api/path.html#pathmatchesglobpath-pattern)                                                                                                                             |

## List a folder, and find the files of a glob

A dataset card names the files of a split by a glob, such as `corpus/test-*`. `readDir(name)` lists the entries of one folder, and `glob(fileSystem, pattern)` gives the paths that match a pattern, as Go's `fs.ReadDir` and fsspec's `glob` do. `walkDir(fileSystem, folder)` gives every entry below a folder, as Go's `fs.WalkDir` does.

```sh
msmarco=$(hf download mteb/MSMARCO_test_top_250_only_w_correct-v2 --repo-type dataset \
  --revision 94fbe7a44c4b2b6a4f663879aa34edb76aca0b8d \
  --include 'README.md' --include 'corpus/*' --include 'queries/*' --include 'data/*' \
  --format quiet)
node listing.ts "$msmarco"
```

```ts title="listing.ts"
import { DirFileSystem, glob, walkDir } from '@zukhruf/fs';

const msmarco = new DirFileSystem(process.argv[2]);
console.log(await msmarco.readDir('.'));
// [
//   { name: 'README.md', isDirectory: false, type: 'symlink' },
//   { name: 'corpus', isDirectory: true },
//   { name: 'data', isDirectory: true },
//   { name: 'queries', isDirectory: true }
// ]
console.log(await glob(msmarco, 'corpus/test-*'));
// [ 'corpus/test-00000-of-00001.parquet' ]
for await (const [path, entry] of walkDir(msmarco, '.'))
  console.log(path, entry.isDirectory ? 'folder' : entry.type);
// README.md symlink
// corpus folder
// corpus/test-00000-of-00001.parquet symlink
// data folder
// data/test-00000-of-00001.parquet symlink
// queries folder
// queries/test-00000-of-00001.parquet symlink
```

- `readDir(name)` gives `{ name, isDirectory }` for each entry of the folder: `name` is the base name. An entry that is no folder also has a `type`: `'file'`, `'symlink'`, or `'other'` for a named pipe, a socket or a device. The entries are sorted by the UTF-8 bytes of their names, as Go sorts them.
- `name` is `.` for the root, or a name that is valid as `fs.ValidPath` of Go says. A name with no folder, or the name of a file, rejects with `FileNotFoundError`, as `open` does for a name with no file.
- A path matches when `path.posix.matchesGlob(path, pattern)` of Node says so: `*` and `?` stay in one folder, `**` crosses folders (`data/**/*.parquet`), `[a-z]`, `[!a]` and `{a,b}` as minimatch reads them. A name that starts with `.` matches only a part that starts with `.`. A `\` escapes nothing; match a `*` with `[*]`. No pattern is malformed: `[` matches the name `[`. A pattern longer than 65,536 characters rejects with the `TypeError` of `matchesGlob`, before any read.
- `glob` lists only the folders that the pattern can reach: one folder for `corpus/test-*`, every folder below for a `**` or a brace. A `**` goes into a folder that starts with `.` only when the part after it matches the name (`**/.cache/*`), as in `fs.glob` of Node, so a `.Trashes` that the process may not read does not fail `**/*.parquet`. A brace with a `/` in it (`{a/.x,b}/*`) goes into dot folders too. It follows no symbolic link. The paths come depth first: each folder's entries in the byte order of their names, a folder before what it holds. A folder of the pattern that the file system does not have gives no match. Every other error rejects: a folder that the process may not read (`EACCES`) does not read as "no file matches", where `fs.glob` of Node takes it for an empty one and gives no error ([ADR 0017](./docs/adr/0017-a-file-system-lists-a-folder-and-matches-a-glob-as-go-io-fs-does.md)).
- `walkDir` gives each entry with its path, hidden names too, a folder before what it holds, and each folder's entries in the byte order of their names. A path starts at the root of the file system, also for a walk of a folder below it: `walkDir(files, 'data')` gives `data/a.parquet`, which `open` takes. It goes into no symbolic link that it finds; the folder that you give can be one, as in Go. The folder itself is no entry.
- A folder that `walkDir` cannot list ends the walk with the error of `readDir`: `FileNotFoundError` for a folder that is not there, whose `path` names the folder, also one below that went away during the walk, or `EACCES` for one that the process may not read ([ADR 0017](./docs/adr/0017-a-file-system-lists-a-folder-and-matches-a-glob-as-go-io-fs-does.md)).
- `DirFileSystem.readDir` reads the folder each time: a folder on the disk changes. A symbolic link is no directory, as Go reports it.

## Read ranges of an open file

A reader of Parquet needs a few ranges of a large file, not all of it. One `read` of a `FileHandle` can give fewer bytes than you ask for, and Node refuses a read of 2 GiB. `RandomAccessFile` reads a range from an open handle until the range is full. It has the members of an `AsyncBuffer` of [hyparquet](https://github.com/hyparam/hyparquet), so hyparquet takes it, and this package does not depend on hyparquet:

```ts title="first-rows.ts"
import { parquetReadObjects } from 'hyparquet';

import { DirFileSystem, RandomAccessFile } from '@zukhruf/fs';

const [root, name] = process.argv.slice(2);
await using handle = await new DirFileSystem(root).open(name);
const { size } = await handle.stat();
const file = new RandomAccessFile(handle, {
  path: name,
  byteLength: size,
  signal: undefined,
});

// For queries/test-00000-of-00001.parquet of mteb/MSMARCO_test_top_250_only_w_correct-v2:
console.log(Buffer.from(await file.slice(0, 4)).toString());
// PAR1
console.log(await parquetReadObjects({ file, rowEnd: 1 }));
// [ { _id: '19335', text: 'anthropological definition of environment' } ]
```

- You keep the handle, and you close it.
- `slice(start, end)` gives the bytes from `start` to `end`, without the one at `end`. With no `end` it goes to `byteLength`.
- One read asks for at most 1 GiB, so a range can be larger than Node reads at once. The range must fit in memory.
- `byteLength` is how far the ranges may go. Give the size of the file, or less for a section from its start.
- A range that the file cannot fill rejects with `UnexpectedEndOfFileError`: its `end` is past `byteLength`, its `start` is past `byteLength` and it has no `end`, or the file became shorter after the open. No range comes back with a part missing.
- A `start` or an `end` that is no whole number, such as the `NaN` that a decoder computes from damaged metadata, rejects with a `TypeError`.
- `signal` has no default, because hyparquet gives `slice` only a start and an end. An aborted signal stops a range before its first read and after each one, with the reason of the signal.
- An error of the disk reaches you as Node gives it. A decoder that calls bad data by a name of its own keeps these errors apart itself ([ADR 0025](./docs/adr/0025-a-random-access-file-fills-each-range-and-each-decoder-keeps-its-own-set-of-read-errors.md)).

## Check a name

A program can hold a name before it has a file system, for example a path in a file that it parses. `isValidName(name)` tells if the name is relative, with `/` between its folders, and has no empty, `.` or `..` element and no lone surrogate. It is the rule of `fs.ValidPath` of Go, with one difference: `.` is not valid.

```ts
import { isValidName } from '@zukhruf/fs';

isValidName('data/train.csv'); // true
isValidName('../train.csv'); // false
isValidName('data//train.csv'); // false
isValidName('a:b.csv'); // true, also on Windows
```

- The answer is the same on every system, it reads nothing from the disk, and it never throws.
- A file system adds its own refusals. On Windows, `DirFileSystem` also refuses a name with a `\` or a `:`, as `filepath.Localize` of Go does. Thus `open` can refuse a name that `isValidName` accepts. Do not join such a name to a folder yourself: on Windows `..\x` is a valid name, and `path.join` reads its `..` as the parent folder.
- Go's `fs.ValidPath` accepts `.`: it names the root, which is no file. `readDir` and `walkDir` take `.` for the root.

## Tell whether a path is in a folder

`containsPath(folder, path)` tells if `path` is `folder` or lies below it. It compares one name at a time, so `/srv/app-old` is not in `/srv/app`, and an entry whose name starts with two dots, such as `..cache`, is in its folder.

```ts
import { containsPath } from '@zukhruf/fs';

containsPath('/srv/app', '/srv/app/..cache/x'); // true
containsPath('/srv/app', '/srv/app'); // true: the folder itself counts
containsPath('/srv/app', '/srv/app-old'); // false
containsPath('/srv/app', '/srv/app/../x'); // false
```

- It reads nothing from the disk, so it is no guard against links: a symbolic link in the folder is in it, wherever it leads. Give real paths (`realpath` of `node:fs/promises`) when a link must not lead out. The disk can change between the check and the use of the path.
- A relative path starts at the working directory, as in `path.relative` of Node, and `''` is the working directory. A trailing separator changes nothing. Letter case counts, also on macOS; only Windows ignores it.
- It does not tell if one relative name climbs above its start, as `filepath.IsLocal` of Go does: in the working directory `/`, `containsPath('.', '../x')` is true, because `/..` is `/`.

See [ADR 0021](./docs/adr/0021-a-folder-contains-a-path-by-its-names-one-at-a-time-and-the-folder-counts.md).

## Check the error code

`isErrno(error, code)` tells if `error` is a Node.js system error with that error code.

```ts
import { isErrno } from '@zukhruf/fs';

try {
  await mkdir(path);
} catch (error) {
  if (!isErrno(error, 'EEXIST')) throw error;
}
```

`isMissingFileError(error)` tells if `error` says that no file is at the path: `ENOENT`, or `ENOTDIR` for a path through a file, for example `file/store`. A folder that the process may not search (`EACCES`) is not a missing file.

```ts
import { isMissingFileError } from '@zukhruf/fs';

try {
  await readFile(path, 'utf8');
} catch (error) {
  if (!isMissingFileError(error)) throw error;
}
```

A listing of a path that is a file gives `ENOTDIR` too. There `isMissingFileError` says that no folder is at the path. `stat` needs neither function: with `throwIfNoEntry: false` it gives `undefined` for a missing file.

`isPermissionError(error)` tells if `error` says that the system keeps this process from the file or folder: `EACCES` or `EPERM`, the set of Go's `fs.ErrPermission` and of Python's `PermissionError`. A read-only file system (`EROFS`) is not one: it refuses the write of every process.

```ts title="denied.ts"
import { chmod, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { TemporaryFiles, isPermissionError } from '@zukhruf/fs';

await using directory = await new TemporaryFiles().directory('denied-', {
  files: { 'settings.json': '{}' },
});
const path = join(directory.path, 'settings.json');
await chmod(path, 0o000);

try {
  await readFile(path, 'utf8');
} catch (error) {
  if (!isPermissionError(error)) throw error;
  console.log('Give this process access to settings.json');
}
// Give this process access to settings.json
```

Root may read every file, and Windows has no file modes, so there the example prints nothing. On Windows, the same codes can also mean that a file is refused for a moment, and `patiently` retries them.

## Errors

An **operational** error is one that a person can fix without a change of the program. `report` of [@zukhruf/errors](../errors/README.md) gives a host its message, and the stack text of any other error. Of the classes of this package, `FileNotFoundError`, `NetworkDirectoryError` and `UnexpectedEndOfFileError` are operational.

| Error                               | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DeniedError`                       | The `DeniedError` of `@zukhruf/sqlite-open`. `tryLock()` throws it when the process can read the file but not write it, and `Presence.tryOpen` and `Presence.removeIfEnded` throw it at once for such a file. `FileLock.check` and `Presence.check` throw it when the process cannot read the file. Its `path` is the path of the lock, and its `cause` is the error of SQLite. Give the process access to the file.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `FileNotFoundError`                 | `open` of a file system rejects with it when the file system has no file at the name: `ENOENT` or `ENOTDIR` on the disk. `readDir` rejects with it when the file system has no folder at the name, also for the name of a file: `ENOENT` or `ENOTDIR` on the disk. `glob` catches it, and gives no match for that folder. `walkDir` rejects with it, as `readDir` does. `snapshot` rejects with it for a root that is no folder, whose name is `.`, and for a symbolic link that points at no file. Its `path` is the name, its `root` the root, and its `cause` the error underneath (`src/dir-file-system.test.ts`). Every other error of Node reaches the caller with its code and the path of the file: for a file that the process may not read, `open` and `snapshot` reject with `EACCES`. For a symbolic link to a folder, `snapshot` rejects with `EISDIR` and does not go into it, as `dirhash.HashDir` of Go does. Operational, and the message says what was looked for: `<root> has no file "corpus.jsonl": put it there, or correct the name` from `open`, `<root> has no folder "x.lock": put it there, or correct the name` from `readDir`, and `There is no folder <root>: make it, or correct the path` for the root. |
| `UnexpectedEndOfFileError`          | `slice` of a `RandomAccessFile` rejects with it when the file has fewer bytes than the range names: `end` is past `byteLength`, or `start` is and `end` is left out, before any read, or a read gives 0 bytes before the range is full, as for a file that is cut after the open. Its `path` is the path that the `RandomAccessFile` was given. Operational, and the message says how many of the bytes the file has, or that an empty range starts past the end that the reader was given: if the file was cut, get the whole file again (`src/random-access-file.test.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `TypeError` `ERR_INVALID_ARG_VALUE` | `directory` rejects with it, and `directorySync` throws it, when a path of `files` is not valid as `fs.ValidPath` of Go says, before anything is made (`src/temporary-files.files.test.ts`). `PresenceGroup.join` rejects with it, and `has` throws it, for a name that cannot be the name of one file, before anything is made (`src/presence-group.test.ts`). `open` and `readDir` of a file system reject with it for such a name, before any read or request (`readDir` takes `.` for the root). `glob` rejects with it for a folder of the pattern that is no valid name, such as `./corpus/*`. `DirFileSystem.snapshot` rejects with it for a file name with a newline, as `dirhash.Hash1` of Go refuses one. `new DirFileSystem('')` throws it, as `os.DirFS` of Go refuses an empty root (`src/dir-file-system.test.ts`). `new RandomAccessFile` throws it for a `byteLength` that is no whole number of 0 or more, and `slice` rejects with it for a `start` or an `end` that is no whole number, a `start` below 0 or an `end` before `start` (`src/random-access-file.test.ts`). Fix the path or the name.                                                                                                                   |
| `DOMException` `NotReadableError`   | `snapshot` of a `DirFileSystem` rejects with it when the size or modification time of a file changes while the snapshot reads it. Its `path` is the path of the file. Take the snapshot again when nothing writes in the folder (`src/dir-file-system.test.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `NetworkDirectoryError`             | `assertLocalDirectory` rejects with it when the directory is on a network file system. Its `directory` is the directory that you gave, and its `fileSystem` names the file system, for example `'NFS'`. Operational: use a local directory.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `SuppressedError`                   | `createExclusive` rejects with it when the create fails and the removal of its draft fails too. Its `suppressed` is the failure of the create, and its `error` is the failure of the removal (`src/create-exclusive.test.ts`). When it finds that no draft is there, it rejects with the failure of the create alone, with its own code: `EROFS` on a read-only file system, `ELOOP` below a loop of symbolic links, or `ERR_INVALID_ARG_VALUE` for a path with a null byte. In a folder that the process may not search, it cannot see if a draft is there, so it rejects with the `SuppressedError`, and both errors are `EACCES`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ENOENT`, `EISDIR`                  | `replace()` of a `PendingFile` rejects with the error of the rename: `ENOENT` when no draft is there, because nobody wrote it or an earlier `replace()` moved it, and on Linux and macOS `EISDIR` when a folder is at the path (`src/pending-file.test.ts`, `src/replace-in-one-step.test.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `EACCES`, `EPERM`, `EBUSY`          | `replace()` of a `PendingFile` rejects with one of these error codes when the system refuses the rename, for example in a folder that became read-only after the draft was written (`src/pending-file.test.ts`). `atomicWrite` and `durableWrite` do the same for their rename. On Windows, each tries a refused rename again for up to 1 second first. In a folder that the process may not write, `atomicWrite` and `durableWrite` do not reach the rename: they reject at once with the error of the `open` of their draft, `EACCES` on Linux and macOS, and Windows does not try it again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ENAMETOOLONG`                      | A write rejects with this error code when the name of its draft is too long for the file system (see "Keep room for the name of the draft", `src/draft.test.ts`). The removal of a draft that fails with `ENAMETOOLONG`, or with `ENOTDIR` for a parent that is a file, means that no draft is there. Thus `createExclusive` rejects with the error of its write, not with a `SuppressedError` (4494d9be), and a `PendingFile` emits no warning.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

A failure that no caller waits for is a process warning, in the shape of [root ADR 0010](../../docs/adr/0010-a-package-warning-names-its-type-code-and-subject-and-keeps-the-failure-as-its-cause.md). A `'warning'` listener reads its type as `name`, its `code`, and its subject in `detail`, one `<term>: <value>` line each. Its `cause` is the failure, and its message ends with the failure's message. `--disable-warning=<code or type>` stops the print. `CreateExclusiveWarning` and `PendingFileWarning` are classes that the package exports, so a listener can test `warning instanceof` the class ([root ADR 0011](../../docs/adr/0011-a-package-warning-is-an-instance-of-its-own-class-which-the-package-exports.md)). With two installed copies of the package, `instanceof` fails across the copies, so compare `code`.

| Warning                  | Code                                    | Detail          | When                                                                                                                                                                                                                  |
| ------------------------ | --------------------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CreateExclusiveWarning` | `ZUKHRUF_FS_DRAFT_REMOVE_FAILED`        | `draft: <path>` | `createExclusive` has its answer, and the removal of its draft fails. The draft stays. A removal that finds no draft emits nothing (`src/create-exclusive.test.ts`).                                                  |
| `PendingFileWarning`     | `ZUKHRUF_FS_PENDING_FILE_REMOVE_FAILED` | `draft: <path>` | The disposal of a `PendingFile` cannot remove its draft, also in `atomicWrite` and `durableWrite`. The draft stays (`src/pending-file.test.ts`). A disposal that finds no draft, as after `replace()`, emits nothing. |

## API

```ts
type Clock = import('@zukhruf/async').Clock;

function atomicWrite(
  path: string,
  content: string | Uint8Array,
  options: { clock: Clock; mode?: number },
): Promise<void>;
function durableWrite(
  path: string,
  content: string | Uint8Array,
  options: { clock: Clock; mode?: number },
): Promise<void>;
class PendingFile implements AsyncDisposable {
  constructor(path: string, options: { readonly clock: Clock });
  readonly draft: string; // the path of the draft, beside path, which the caller writes
  replace(): Promise<void>; // moves the draft over path in one step; again, once the draft was written again
  [Symbol.asyncDispose](): Promise<void>; // removes a draft that no replace moved; never rejects: a draft that stays gives a PendingFileWarning
}
function syncDirectory(path: string): Promise<void>;
function createExclusive(
  path: string,
  content: string,
  options: { clock: Clock },
): Promise<boolean>;
const draftSuffixLength: number;
function safeFileName(key: string, longestSuffix: number): string;
function patiently<T>(
  operation: () => Promise<T>,
  options: { clock: Clock },
): Promise<T>;
function containsPath(folder: string, path: string): boolean;
function isValidName(name: string): boolean;
function isErrno(error: unknown, code: string): boolean;
function isMissingFileError(error: unknown): boolean;
function isPermissionError(error: unknown): boolean;
function assertLocalDirectory(directory: string): Promise<void>;

class NetworkDirectoryError extends Error {
  readonly name: 'NetworkDirectoryError'; // operational
  readonly directory: string;
  readonly fileSystem: string;
}

class CreateExclusiveWarning extends Error {
  readonly code: 'ZUKHRUF_FS_DRAFT_REMOVE_FAILED';
  readonly detail: string; // draft: <path>
  constructor(failure: unknown, subject: { draft: string });
}

class PendingFileWarning extends Error {
  readonly code: 'ZUKHRUF_FS_PENDING_FILE_REMOVE_FAILED';
  readonly detail: string; // draft: <path>
  constructor(failure: unknown, subject: { draft: string });
}

class FileLock implements Disposable {
  static open(path: string): FileLock;
  static check(path: string): 'locked' | 'unlocked' | 'missing';
  tryLock(): boolean;
  unlock(): void;
  [Symbol.dispose](): void;
}

class Presence implements Disposable {
  readonly path: string;
  static tryOpen(path: string): Presence | undefined;
  static open(
    path: string,
    options: { clock: Clock },
  ): Promise<Presence | undefined>;
  static check(path: string): 'present' | 'ended' | 'missing';
  static removeIfEnded(
    path: string,
    options: { clock: Clock },
  ): Promise<'removed' | 'present' | 'missing'>;
  remove(options: { clock: Clock }): Promise<void>;
  [Symbol.dispose](): void;
}

class PresenceGroup {
  constructor(folder: string);
  join(name: string, options: { clock: Clock }): Promise<AsyncDisposable>;
  has(name: string): boolean;
  members(): Promise<string[]>;
  sweep(options: { clock: Clock }): Promise<void>;
}

class FileStamp {
  readonly path: string;
  readonly modifiedAt: Date | undefined;
  static read(path: string): Promise<FileStamp>;
  static readSync(path: string): FileStamp;
  equals(other: FileStamp): boolean;
  toString(): string;
}

class FileStamps {
  readonly stamps: readonly FileStamp[];
  get modifiedAt(): Date | undefined;
  static read(paths: readonly string[]): Promise<FileStamps>;
  static readSync(paths: readonly string[]): FileStamps;
  equals(other: FileStamps): boolean;
  toString(): string;
}

interface TemporaryDirectory extends AsyncDisposable {
  path: string;
  cleanup: () => Promise<void>;
}
interface TemporaryDirectorySync extends Disposable {
  path: string;
  cleanup: () => void;
}
interface TemporaryDirectoryOptions {
  parent?: string; // default: os.tmpdir()
  files?: Readonly<Record<string, string | Uint8Array>>; // relative path -> content
}
class TemporaryFiles {
  directory(
    prefix: string,
    options?: TemporaryDirectoryOptions,
  ): Promise<TemporaryDirectory>;
  directorySync(
    prefix: string,
    options?: TemporaryDirectoryOptions,
  ): TemporaryDirectorySync;
}

interface FileSystem {
  open(name: string): Promise<import('node:fs/promises').FileHandle>;
  readDir(name: string): Promise<readonly DirEntry[]>; // name is '.' for the root
  snapshot(): Promise<string>;
}
type DirEntry =
  | { readonly name: string; readonly isDirectory: true } // name is the base name
  | {
      readonly name: string;
      readonly isDirectory: false;
      readonly type: 'file' | 'symlink' | 'other'; // 'other' is a named pipe, a socket or a device
    };
class DirFileSystem implements FileSystem {
  constructor(root: string); // '.' is the working directory; '' throws a TypeError
  readonly root: string;
  open(name: string): Promise<import('node:fs/promises').FileHandle>;
  readDir(name: string): Promise<readonly DirEntry[]>;
  snapshot(): Promise<string>; // h1:<base64 of Go's dirhash.Hash1 over every file under root>
}
function glob(fileSystem: FileSystem, pattern: string): Promise<string[]>; // pattern: Node's path.posix.matchesGlob
function walkDir(
  fileSystem: FileSystem,
  folder: string, // '.' for the root
): AsyncGenerator<readonly [path: string, entry: DirEntry]>; // path starts at the root of the file system
function readFile(fileSystem: FileSystem, name: string): Promise<Buffer>;
function readFile(
  fileSystem: FileSystem,
  name: string,
  encoding: BufferEncoding,
): Promise<string>;

class RandomAccessFile {
  constructor(
    handle: import('node:fs/promises').FileHandle, // the caller closes it
    options: {
      readonly path: string; // the name for an error
      readonly byteLength: number; // how far the ranges may go; no whole number of 0 or more throws a TypeError
      readonly signal: AbortSignal | undefined;
    },
  );
  readonly byteLength: number;
  slice(start: number, end?: number): Promise<ArrayBuffer>; // end: default byteLength
}

class UnexpectedEndOfFileError extends Error {
  readonly name: 'UnexpectedEndOfFileError'; // operational
  readonly path: string; // the path that the RandomAccessFile was given
  // available: how many bytes of the range, from start, the file has
  constructor(
    path: string,
    range: {
      readonly start: number;
      readonly end: number;
      readonly available: number;
    },
  );
}

class FileNotFoundError extends Error {
  readonly name: 'FileNotFoundError'; // operational
  readonly path: string; // the name that open or readDir was given, or that snapshot read
  readonly root: string; // the root of the file system
  // kind: what the thrower looked for at path
  constructor(
    kind: 'file' | 'folder',
    path: string,
    root: string,
    options: { cause: unknown },
  );
}
```

## Documentation

**Recipes**

- [Keep a state file that a crash never corrupts](./docs/recipes/keep-a-state-file-that-a-crash-never-corrupts.md)
- [Give each test its own temporary directory](./docs/recipes/give-each-test-its-own-temporary-directory.md)
- [Know when a result is stale](./docs/recipes/know-when-a-result-is-stale.md)
- [Tell a missing file apart](./docs/recipes/tell-a-missing-file-apart.md)

**Design for review**

- [Read-only file systems](./docs/design/file-systems/README.md): the API on paper of the read-only file systems, built in 75331964 (#7891), whose Hugging Face file system ADR 0018 removed; its recipes run on `@zukhruf/fs`, and one also on the qrels format `BeirQrels` of `@zukhruf/evals/ranking` (#11270).

**Decisions**

- [ADR 0001](./docs/adr/0001-the-writes-through-a-draft-are-one-package.md): the writes through a draft are one package.
- [ADR 0002](./docs/adr/0002-a-file-lock-is-an-exclusive-sqlite-transaction.md): a file lock is an exclusive SQLite transaction.
- [ADR 0003](./docs/adr/0003-the-content-is-bytes-and-the-caller-sets-the-file-mode-of-the-draft.md): the content is bytes, and the caller sets the file mode of the draft (amended 2026-12-26 by ADR 0024: another writer can fill the draft, through a `PendingFile`).
- [ADR 0004](./docs/adr/0004-a-file-stamp-is-the-stat-data-that-git-compares.md): a file stamp is the stat data that git compares.
- [ADR 0005](./docs/adr/0005-a-write-waits-on-the-clock-that-the-caller-gives.md): a write waits on the clock that the caller gives.
- [ADR 0006](./docs/adr/0006-a-temporary-directory-retries-its-removal-and-gives-its-real-path.md): a temporary directory retries its removal and gives its real path (superseded in part by [root ADR 0006](../../docs/adr/0006-production-code-and-tests-make-a-temporary-directory-with-temporaryfiles-of-zukhruf-fs.md)).
- [ADR 0007](./docs/adr/0007-a-presence-is-a-file-lock-that-its-owner-holds-while-it-lives.md): a presence is a file lock that its owner holds while it lives.
- [ADR 0008](./docs/adr/0008-a-file-lock-refuses-a-file-that-its-process-cannot-write.md): a file lock refuses a file that its process cannot write.
- [ADR 0009](./docs/adr/0009-a-temporary-directory-writes-the-files-of-a-record-and-a-path-is-valid-as-go-fs-validpath-says.md): a temporary directory writes the files of a record, and a path is valid as Go's `fs.ValidPath` says (amended 2026-12-26: `isValidName` exports the part that is the same on every system; amended 2026-12-27: a name with a lone surrogate is refused).
- [ADR 0010](./docs/adr/0010-a-presence-opens-through-a-moment-that-another-handle-holds-its-lock.md): a presence opens through a moment that another handle holds its lock.
- [ADR 0011](./docs/adr/0011-read-only-file-systems-are-part-of-zukhruf-fs-and-the-hugging-face-one-is-a-subpath-with-an-optional-peer.md): read-only file systems are part of `@zukhruf/fs`, and the Hugging Face one is a subpath with an optional peer (accepted; superseded in part by ADR 0018).
- [ADR 0012](./docs/adr/0012-a-file-system-opens-a-file-by-its-name-and-gives-nodes-filehandle-as-gos-fs-fs-opens-an-fs-file.md): a file system opens a file by its name and gives Node's `FileHandle`, as Go's `fs.FS` opens an `fs.File` (accepted; amended 2026-12-26 by ADR 0025: a parquet reader takes a `RandomAccessFile` over the handle).
- [ADR 0013](./docs/adr/0013-a-missing-file-is-a-filenotfounderror-that-open-rejects-with.md): a missing file is a `FileNotFoundError` that `open` rejects with (accepted; superseded in part by ADR 0018).
- [ADR 0014](./docs/adr/0014-a-hugging-face-file-system-reads-only-at-a-commit-through-the-cache-folder-that-the-caller-gives.md): a Hugging Face file system reads only at a commit, through the cache folder that the caller gives (superseded by ADR 0018).
- [ADR 0015](./docs/adr/0015-a-snapshot-names-the-bytes-of-a-whole-file-system.md): a snapshot names the bytes of a whole file system (accepted; superseded in part by ADR 0018).
- [ADR 0016](./docs/adr/0016-a-directory-sync-is-exported-and-does-nothing-on-windows.md): a directory sync is exported, and it does nothing on Windows (accepted).
- [ADR 0017](./docs/adr/0017-a-file-system-lists-a-folder-and-matches-a-glob-as-go-io-fs-does.md): a file system lists a folder and matches a glob as Go's `io/fs` does (accepted; amended 2026-12-17: the matcher is Node's `path.posix.matchesGlob`; amended 2026-12-26: an entry tells the type of a file, and `walkDir` walks a folder; superseded in part by ADR 0018).
- [ADR 0018](./docs/adr/0018-a-hugging-face-repository-is-read-through-the-hf-cli-into-a-folder.md): a Hugging Face repository is read through the `hf` CLI into a folder (accepted; amended 2026-12-25: a `DirFileSystem` refuses an empty root).
- [ADR 0019](./docs/adr/0019-a-presence-group-is-a-folder-with-a-presence-for-each-member.md): a presence group is a folder with a presence for each member (accepted).
- [ADR 0020](./docs/adr/0020-one-predicate-says-that-no-file-is-at-a-path.md): one predicate says that no file is at a path (accepted).
- [ADR 0021](./docs/adr/0021-a-folder-contains-a-path-by-its-names-one-at-a-time-and-the-folder-counts.md): a folder contains a path by its names, one at a time, and the folder counts (accepted).
- [ADR 0022](./docs/adr/0022-the-reserved-lock-elects-one-of-the-handles-that-try-a-file-lock-at-one-instant.md): the reserved lock of SQLite elects one of the handles that try a file lock at one instant (accepted).
- [ADR 0023](./docs/adr/0023-a-permission-error-is-eacces-or-eperm-and-not-a-read-only-file-system.md): a permission error is `EACCES` or `EPERM`, and not a read-only file system (accepted).
- [ADR 0024](./docs/adr/0024-a-pending-file-replaces-a-path-once-its-caller-wrote-the-draft.md): a pending file replaces a path once its caller wrote the draft (accepted).
- [ADR 0025](./docs/adr/0025-a-random-access-file-fills-each-range-and-each-decoder-keeps-its-own-set-of-read-errors.md): a random access file fills each range, and each decoder keeps its own set of read errors (accepted; amended 2026-12-26: `slice` also refuses a `start` or an `end` that is no whole number; superseded in part 2026-12-27: the decoder of evals is in `@capricious/collections`).
