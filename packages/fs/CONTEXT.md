# Fs

Helpers that write files, a stamp that tells that a file changed, and a file system that reads a folder. A reader of the file never sees a part of a write. A process that stops during a write leaves the old content or the new content in the file. A file lock lets one process at a time hold a file, and the kernel frees it when that process stops.

## Language

**Write**:
A caller puts new content into the file at a path.
_Avoid_: Save, store, persist

**Draft**:
A file beside the path, with a unique name. A write fills the draft first. Then it puts the draft at the path.
_Avoid_: Temp file, scratch file

**Pending file**:
A draft that the caller writes, by any tool, and that replaces the path in one step once it is whole (`PendingFile`, ADR 0024). The name comes from `PendingFile` of Go's `renameio`. A disposal removes a draft that never replaced the path.
_Avoid_: Temp file, stream (a stream is one way to write the draft), transaction

**Replace in one step**:
A write moves its draft over the path with one rename. A reader sees the old content or the new content, never a part of it.
_Avoid_: Atomic (it has more than one meaning), swap, overwrite

**Durable**:
The new content and its replacement are on the disk. They stay after a power loss.
_Avoid_: Safe, flushed, synced (the sync is the operation, not the result)

**Directory sync**:
The sync of a directory's entries to the disk (`syncDirectory`, ADR 0016). It makes a file created, renamed, linked or removed in the directory durable. On Windows it does nothing.
_Avoid_: Flush, fsync of the parent (the caller names the directory itself)

**Create if absent**:
A write puts its draft at the path only when no file is at the path. When a file is there, the write changes nothing.
_Avoid_: Exclusive (it also names a lock mode), lock

**Refused for now**:
Windows refuses a file for a moment with `EPERM`, `EACCES`, or `EBUSY`. A delete of the file is in progress, or another program holds the file open with no sharing.
_Avoid_: Locked, busy (SQLite uses busy for a different thing)

**Error code**:
The `code` of a Node.js system error, for example `ENOENT`.
_Avoid_: Errno (the C name of a number), status

**Network directory**:
A directory on a file system that other machines share, for example NFS or SMB. File locks in it are not shared reliably between machines.
_Avoid_: Remote directory, mounted directory (a local disk is mounted too)

**Hashed name**:
The file name of a key that is too long for a file name, or that is not well-formed Unicode. It is the start of the key's encoding, `%%`, and the SHA-256 of the key.
_Avoid_: Truncated name, short name

**File lock**:
A lock on a file that the kernel holds for one handle at a time. The kernel frees it when the process of the holder stops, however it stops. It is an exclusive SQLite transaction on the file.
_Avoid_: Claim (the election uses a file lock as its claim), presence (a file lock that one owner holds on a file of its own while it lives), lock file (a file whose presence is the lock, which stays when its holder dies)

**Handle**:
An open `FileLock` of a path. It takes the file lock with `tryLock()` and lets it go with `unlock()`, and it stays open for the next `tryLock()`. Two handles in one process exclude each other too (`src/file-lock.test.ts`).
_Avoid_: Connection (the SQLite database in the handle), descriptor (a file descriptor of the kernel; a close of another descriptor of the file drops the lock)

**Presence**:
The file lock that one owner holds on a file of its own while it lives (`Presence`, ADR 0007). Another process checks the file: a held lock means that the owner runs, also when it is frozen; a free lock means that it stopped, also after `SIGKILL`. The names come from FreeBSD `pidfile(3)`.
_Avoid_: Pid file (the file holds no process id, and an owner is not a process), heartbeat (a frozen owner stays present), liveness

**Presence group**:
A folder with a presence for each member, in the file `<name>.presence` (`PresenceGroup`, ADR 0019). Other processes ask it which members still run. Erlang has the same concept as `pg`, and Curator as `GroupMember`.
_Avoid_: Registry, cluster, pool, session directory (the mutex's folder, which also holds a record of each session)

**Member**:
An owner that joined a presence group with a name that no member had before. It runs until it is disposed or its process ends. After that, a name with no held presence belongs to a member that ended.
_Avoid_: Node, peer, client, owner (it holds a presence, with or without a group)

**File stamp**:
What the file system says about the file at a path: its device, its inode, its size, and the times of its last write and its last change, to the nanosecond. A write or a new file at the path changes it. A missing file has a stamp of its own.
_Avoid_: Fingerprint (a hash of the content), version (`@zukhruf/sqlite-data-version` gives a different number), checksum, mtime (one part of the stamp)

**Temporary directory**:
A directory that one acquisition owns, at its real path: empty, or with the files of a record that it writes before it gives the path. Its disposal removes it with all that it holds, and retries while Windows refuses a file for a moment.
_Avoid_: Scratch directory, temp dir

**Missing file**:
No file is at the path, or a part of the path is a file and not a folder (`ENOENT`, `ENOTDIR`). `isMissingFileError` tells it from an error. A folder that the process may not search is not a missing file: its error reaches the caller. A file system rejects an open of a missing file with `FileNotFoundError`, and a listing of a missing folder, or a snapshot of a missing root or of a symbolic link to a missing file, too: a folder is a file, as in Go, and the name of a file is no folder (ADR 0017).
_Avoid_: Absent, deleted (a missing file can also never have existed)

**Permission error**:
An error that says that the system keeps this process from the file or folder (`EACCES`, `EPERM`), as Go's `fs.ErrPermission` and Python's `PermissionError` have it. `isPermissionError` tells it from other errors. The error of a write on a read-only file system (`EROFS`) is not one: that file system refuses the write of every process.
_Avoid_: Denied file, refused (Windows refuses a file for a moment: refused for now), read-only

**Contains**:
A folder contains a path when the path is the folder or lies below it, by the names of the two paths (`containsPath`, ADR 0021). The disk is not read, so a symbolic link counts where it is, not where it leads.
_Avoid_: Inside (it does not say which of two paths is the folder), prefix (`/a/bc` starts with `/a/b` and is not in it)

**File system**:
A tree of files that only reads. It opens a file by its name, lists the entries of a folder, and names the bytes that it holds with a snapshot. Go's `io/fs.FS` and `fs.ReadDirFS`. `readFile(fileSystem, name)` reads a whole file through `open`, as Go's `fs.ReadFile`.
_Avoid_: Source (it names no kind of thing), provider, VFS (a VFS mounts files into the process)

**Name**:
The path of a file inside a file system: relative, with `/` between its folders, valid as `fs.ValidPath` of Go says, except that `.`, the root, is no name of a file. `isValidName` tells it, with the same answer on every system.
_Avoid_: Key, path (a path is a place on the disk)

**Directory entry**:
A file or a folder in a folder, as a listing gives it: its base name, whether it is a folder, and, for one that is no folder, its type. The type is `file`, `symlink`, or `other` for a named pipe, a socket or a device. Go's `fs.DirEntry`.
_Avoid_: File info (Go's `FileInfo` also has the size and the times), stat, node

**Random access file**:
An open file whose bytes are read by ranges, each from a start to an end (`RandomAccessFile`, ADR 0025). A range comes back full or not at all. The caller keeps the handle. The name comes from `RandomAccess` of .NET.
_Avoid_: Buffer (hyparquet's `AsyncBuffer` holds no bytes), stream (it goes from the start to the end), slice (the method that reads one range)

**Unexpected end of file**:
The file has fewer bytes than the range names (`UnexpectedEndOfFileError`), for example because it was cut after the open. Go's `io.ErrUnexpectedEOF`.
_Avoid_: Short read (one read that gives fewer bytes than it was asked for, which is normal), truncated file (one cause of it)

**Listing**:
The directory entries of one folder that `readDir` gives, sorted by the UTF-8 bytes of their names, as Go's `fs.ReadDir` sorts them. The root is `.`.
_Avoid_: Tree (the Hub's word for a recursive listing), ls, scan

**Walk**:
Every directory entry below a folder, each with its path from the root of the file system, a folder before what it holds. `walkDir` gives it and goes into no symbolic link. Go's `fs.WalkDir` (ADR 0017).
_Avoid_: Recursive listing (a listing is of one folder), crawl, traversal

**Glob**:
A pattern of paths that Node's `path.posix.matchesGlob` reads: `*` and `?` stay in one folder, `**` crosses folders, as fsspec's `glob` reads the `data_files` of a Hugging Face dataset. `glob(fileSystem, pattern)` lists the folders that the pattern can reach, a folder that starts with `.` only when the pattern names it there, and gives the paths that match (ADR 0017).
_Avoid_: Wildcard, regex, Go pattern (Go's `path.Match` has no `**`)

**Revision**:
The 40-character commit of a Hub repository that `hf download --revision` downloads into the folder of that commit in the cache of huggingface_hub, as the Hub and MTEB's task metadata name it (ADR 0018).
_Avoid_: Branch and tag (they move), version

**Snapshot**:
The name of the bytes of a whole file system: Go's `h1:` directory hash of every file of a folder. The same bytes give the same snapshot.
_Avoid_: Checksum, fingerprint, version, stamp (a file stamp is the stat data of one file)
