# @zukhruf/systemd

Ask a service manager of systemd, the service manager of Linux, for facts of itself. The package runs `systemctl` of the machine and gives what it prints, by name.

The package is private while it is built (backlog #10186). It has one call today: `Manager.show()`, for the version of a manager.

## Use it

```ts
import { Manager } from '@zukhruf/systemd';

const manager = new Manager(['--user'], {
  env: process.env,
  clock: globalThis,
});
const { Version } = await manager.show(['Version']);
console.log(Version); // 263-1
```

## Choose the manager

The first argument is the options of systemctl(1) that select a manager. `['--user']` is the manager of the user of this process, and `['--system']` is the manager of the machine. The types also take the transports of systemctl(1): `--host=` and `--machine=` after the scope, and `--capsule=` alone. No test runs the transports yet.

The constructor runs nothing. Each call starts one `systemctl`, which it finds on the `PATH` of `env`. The process gets only `PATH`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS` and `SSH_AUTH_SOCK` of `env`, and `LC_ALL=C`.

## Errors

The errors are those of [@zukhruf/process](../../process/README.md).

| Error                  | When                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `StartError`           | `systemctl` is not on the `PATH` of `env`, so this system has no systemd.                                                  |
| `ExitError`            | `systemctl` ended with a code that is not 0, for example because it cannot reach the manager. Its message holds the words. |
| the reason of `signal` | The signal aborted.                                                                                                        |

## API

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

type Connection =
  | readonly [scope: '--user' | '--system']
  | readonly [
      scope: '--user' | '--system',
      transport: `--host=${string}` | `--machine=${string}`,
    ]
  | readonly [capsule: `--capsule=${string}`];

type ManagerProperty = 'Version';

class Manager {
  constructor(connection: Connection, options: SystemdOptions);
  readonly connection: Connection;
  show<N extends ManagerProperty>(
    names: readonly [N, ...N[]],
    options?: CancelOptions,
  ): Promise<Readonly<Record<N, string>>>;
}
```

## Documentation

- [Copied code](./docs/copied-code.md): each copy of code in this package, as the Rule of Three asks.

## Development

- `npx nx run systemd:test` builds the package and runs its tests.
- The tests need Docker Engine 28.0.0 or newer, because the container starts with `--security-opt writable-cgroups=true`. An older engine refuses the start.
- The tests passed on one Linux machine, x64 with Docker (2026-12-24). They did not run yet on a Mac with Docker Desktop, which needs 4.39.0 or newer for that engine, or in CI.
- Each test starts a container of its own, whose first process is a real systemd. It has no `--privileged`, and no test reaches a systemd of the machine.
- [`src/testing/Dockerfile`](./src/testing/Dockerfile) is the machine. It is built on Debian unstable for systemd 263, and on Ubuntu 26.04 for 259, each with the packages of 2026-12-18 from the snapshot of its archive. The images stay on the engine as `zukhruf-systemd:<hash>`.
