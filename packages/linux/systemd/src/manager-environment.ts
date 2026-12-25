import type { Manager } from './manager.ts';
import { checkArgument } from './names.ts';
import type { CancelOptions } from './program.ts';

/** The environment that a manager gives to each process that it starts. No error of this class holds a value of it. */
export class ManagerEnvironment {
  readonly #manager: Manager;

  constructor(manager: Manager) {
    this.#manager = manager;
  }

  /** `show-environment`. */
  async read(
    options?: CancelOptions,
  ): Promise<Readonly<Record<string, string>>> {
    const stdout = await this.#manager.systemctl(
      ['show-environment', '--output=json'],
      options,
    );
    const variables = parsed(stdout);
    if (!isVariables(variables))
      throw new Error('systemctl show-environment gave no object of strings');
    return variables;
  }

  /** `set-environment`: all of the variables, or none when systemd refuses one. A value that is longer than the kernel takes in one argument rejects with the SpawnRefusedError (`E2BIG`) of `@zukhruf/process`. A value is in the arguments of `systemctl`, which other users of the machine can read while it runs. */
  async set(
    variables: Readonly<Record<string, string>>,
    options?: CancelOptions,
  ): Promise<void> {
    const entries = Object.entries(variables);
    for (const [name, value] of entries) {
      checkName(name);
      checkArgument(value, `The value of ${JSON.stringify(name)}`);
    }
    await this.#manager.systemctl(
      [
        'set-environment',
        '--',
        ...entries.map(([name, value]) => `${name}=${value}`),
      ],
      options,
    );
  }

  /** `unset-environment`: takes back what `set()` did. A variable that the manager has from its own start, such as `PATH`, gets its first value again. */
  async unset(
    names: readonly [string, ...string[]],
    options?: CancelOptions,
  ): Promise<void> {
    for (const name of names) checkName(name);
    await this.#manager.systemctl(
      ['unset-environment', '--', ...names],
      options,
    );
  }
}

/** systemd refuses each other wrong name itself. */
function checkName(name: string): void {
  // `A=B` with the value `c` would set A, and an unset of `A=B` would look at the value of A.
  const equals = name.indexOf('=');
  if (equals !== -1)
    throw new RangeError(
      `The name of a variable has a "=" after ${JSON.stringify(name.slice(0, equals))}`,
    );
  checkArgument(name, `The name ${JSON.stringify(name)}`);
}

function parsed(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    // The SyntaxError quotes the text, and with it a value.
    throw new Error('systemctl show-environment gave no JSON');
  }
}

function isVariables(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((variable) => typeof variable === 'string')
  );
}
