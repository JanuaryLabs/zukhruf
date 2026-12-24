import { randomBytes } from 'node:crypto';

import type { Environment } from '@zukhruf/process';

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Compose sets these itself after it reads the env file (Compose 5.6.1, ADR 0004). */
const SET_BY_COMPOSE: ReadonlySet<string> = new Set([
  'COMPOSE_PROJECT_NAME',
  'PWD',
]);

/**
 * The variables of the Compose files as the CLI gets them. The env file holds
 * each name and a reference to its value, and the values are in the
 * environment of the CLI, so none of them is on the disk (ADR 0004).
 */
export interface ComposeVariables {
  readonly file: string;
  /** The whole environment of the CLI: its own names and the values. */
  readonly environment: Environment;
}

/** Refuses a name that Compose sets or that `cli`, the environment that the CLI needs, has: each beats the env file, so the value could not reach the files. */
export function composeVariables(
  variables: Readonly<Record<string, string>>,
  cli: Environment,
): ComposeVariables {
  for (const name of Object.keys(variables)) {
    if (!NAME.test(name))
      throw new TypeError(
        `The variable name ${JSON.stringify(name)} is not a name that Compose reads: letters, digits and _, not first a digit.`,
      );
    if (SET_BY_COMPOSE.has(name) || Object.hasOwn(cli, name))
      throw new TypeError(
        `The variable name ${JSON.stringify(name)} has a value of the Docker CLI's own, so yours cannot reach the Compose files. Give the variable another name.`,
      );
  }
  // Random, because a variable with the name of a reference would lose its value to it.
  const prefix = `VALUE_${randomBytes(16).toHex()}`;
  const references = Object.entries(variables).map(([name, value], index) => ({
    name,
    value,
    reference: `${prefix}_${index}`,
  }));
  return {
    file: references
      .map(({ name, reference }) => `${name}=\${${reference}}\n`)
      .join(''),
    environment: {
      ...cli,
      ...Object.fromEntries(
        references.map(({ reference, value }) => [reference, value]),
      ),
    },
  };
}
