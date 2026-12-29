# The socket of a directory is a plain pipe named by a hash of the folder

Tests changed on 2026-12-29 (#11961): the tests of a directory of 200 bytes and of the pipe on Windows are deleted from `wire-compatibility.test.ts`. The test of a symlink and `src/testing/directory-socket.ts` stay.

Status: Accepted 2026-12-07 (backlog #7552).

Decision-makers: Ezz gave the go to break the wire ("break things. it is fine"). The zukhruf session of #7552 chose the name from the leaders below.

`SocketStore` listened on the rooted name `<directory>/lock.sock` of `@zukhruf/pipes`. A Unix socket path must fit in `sun_path`: 103 bytes on macOS and 107 bytes on Linux, with the ending zero byte. Thus a directory longer than about 93 bytes made `new SocketStore` throw a `RangeError`. The first commit of the package (5ae78e33, 2026-10-05) put `lock.sock` in the directory and listed "the directory path is long" as a case for another store. `@zukhruf/single-flight` copied this placement. On 2026-11-15, ADR 0005 of `@zukhruf/election` rejected the same placement for its leader pipe for this reason: "Its socket path grows with the directory, and above 103 bytes `new PipeEndpoint` throws a `RangeError`."

The directory names the group of processes. The address of the socket only has to be short, and the same for each process of the group.

## Decision

The constructor of `SocketStore` makes the directory with `mkdirSync(directory, { recursive: true })`. The endpoint of the lock server is then:

```ts
new PipeEndpoint(hash('sha256', realpathSync.native(directory)).slice(0, 32), {
  prefix: 'zukhruf-mutex',
});
```

The name is plain, so `@zukhruf/pipes` puts it in its folder of the user: `/tmp/zukhruf-mutex-<uid>/<hash>` on macOS and Linux (pipes ADR 0002), and `\\.\pipe\zukhruf-mutex-<hash>` on Windows. The socket path has about 56 bytes for each directory.

The hash is of `realpathSync.native`, not of the JavaScript `realpathSync`. Measured with Node 26.12.1 on macOS (a file system that ignores case): `casedir`, `CASEDIR` and a symlink to the folder `CaseDir` all give `…/CaseDir` with the native call, and the JavaScript call keeps the case that the caller typed. Thus each spelling of one directory gives one socket. The real path needs the directory, so the store makes it first, in its constructor. Before this, the directory was made only at the first campaign of the election. `@zukhruf/single-flight` does the same since its ADR 0012.

The other files stay in the directory: `leader.lock`, `leader.epoch` and the folder `sessions`.

`@zukhruf/pipes` does not change. Its rooted names are of its own domain, and other packages use them.

The leaders:

- **OpenSSH `ControlPath %C`.** The control socket of a connection is a hash of the local host, the remote host, the port and the user, in a short folder of the user. Not read in source: from the `ssh_config(5)` manual.
- **The Nx daemon.** Its socket is in a short folder, named for the workspace root. Partly read: in nx 24, `dist/src/daemon/tmp-dir.js` and `socket-utils.js` give the path from the native `socket_path.rs`, which was not read.
- **The Turborepo daemon.** Its socket is named by a hash of the repository root, in a short folder. Not read.

## Considered Options

- **Keep the socket in the directory.** A long directory throws a `RangeError`. This is the problem.
- **A random name, and a record of the address in the directory, as the election does.** Each connect must read the record first, and a record of a dead leader is one more case to handle. A deterministic name has neither cost, and the record gives nothing that the name does not.
- **The socket in the directory for a short path, and in the pipes folder for a long path.** The address then depends on the length of the data, not on a rule. Two processes of one group must compute the same length to meet.

## Consequences

- A directory of any length works. The `RangeError` of a long directory is gone.
- Processes of a published version and of this version do not meet in one directory: they listen on two addresses.
- The socket is in a folder of the user, so processes of two users cannot share a directory. The leader pipe of the election is in the same kind of folder.
- The store makes its directory when it is made.
- On Windows, the name was already a hash. Now it is a hash of the real path of the directory, not of the lowercased socket path. Windows is not proven (#4340).

## Confirmation

- `src/lock-stores/socket/wire-compatibility.test.ts`: two stores on a directory of 200 bytes (in Arabic letters, so bytes and characters differ) share one key. A mutant with the socket back at `<directory>/lock.sock` fails it. The faked-Windows tests pin the pipe name `\\.\pipe\zukhruf-mutex-<hash>`.
- `src/lock-stores/socket/socket-store.test.ts`: a store on a symlink to a directory follows the leader of that directory. A mutant that hashes the typed path fails it.
- `src/testing/directory-socket.ts` spells out the address for the stand-in leaders and peers of the tests.
