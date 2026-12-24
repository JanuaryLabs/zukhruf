import type { Clock } from '@zukhruf/async';
import { Command, type Environment, ExitError } from '@zukhruf/process';

/** What the programs of systemd need. */
export interface SystemdOptions {
  /** Read here: PATH (finds the programs), XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS (find the user manager), SSH_AUTH_SOCK (for `--host`). Production gives `process.env`. */
  env: Environment;
  /** The clock of the child processes. Production gives `globalThis`. */
  clock: Clock;
}

export interface CancelOptions {
  /** Ends the wait, not the work of systemd. The call then rejects with `signal.reason`. */
  signal?: AbortSignal;
}

/** Which manager `systemctl` talks to, as the options of systemctl(1) that select it. */
export type Connection =
  | readonly [scope: '--user' | '--system']
  | readonly [
      scope: '--user' | '--system',
      transport: `--host=${string}` | `--machine=${string}`,
    ]
  | readonly [capsule: `--capsule=${string}`];

/** A property of the manager itself, by its name in org.freedesktop.systemd1(5). */
export type ManagerProperty = 'Version';

/** One service manager, here or on another machine. It knows no unit type and no file. */
export class Manager {
  readonly connection: Connection;
  readonly #options: SystemdOptions;

  constructor(connection: Connection, options: SystemdOptions) {
    this.connection = connection;
    this.#options = options;
  }

  /** `show` with no unit: facts of the manager itself, as systemd prints them. */
  async show<N extends ManagerProperty>(
    names: readonly [N, ...N[]],
    options?: CancelOptions,
  ): Promise<Readonly<Record<N, string>>> {
    const { env, clock } = this.#options;
    const systemctl = new Command(
      'systemctl',
      [
        ...this.connection,
        '--no-ask-password',
        '--no-pager',
        'show',
        `--property=${names.join(',')}`,
      ],
      {
        env: {
          PATH: env['PATH'],
          XDG_RUNTIME_DIR: env['XDG_RUNTIME_DIR'],
          DBUS_SESSION_BUS_ADDRESS: env['DBUS_SESSION_BUS_ADDRESS'],
          SSH_AUTH_SOCK: env['SSH_AUTH_SOCK'],
          LC_ALL: 'C',
        },
        clock,
      },
    );
    const run = await systemctl.run(options);
    if (run.exitCode !== 0) throw new ExitError('systemctl show', run);
    // Each line is `Name=value`, and a value can hold a `=` of its own.
    const facts = Object.fromEntries(
      run.stdout
        .trimEnd()
        .split('\n')
        .map((line) => {
          const equals = line.indexOf('=');
          return [line.slice(0, equals), line.slice(equals + 1)];
        }),
    );
    if (!hasEach(facts, names))
      throw new Error(
        `systemctl show gave ${run.stdout}, not each of ${names.join(', ')}`,
      );
    return facts;
  }
}

function hasEach<N extends string>(
  facts: Readonly<Record<string, string>>,
  names: readonly N[],
): facts is Readonly<Record<N, string>> {
  return names.every((name) => Object.hasOwn(facts, name));
}
