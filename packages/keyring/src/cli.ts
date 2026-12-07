#!/usr/bin/env node
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';

import { read } from 'read';

import { Entry } from './entry.ts';
import { KeyringUnavailableError } from './keyring-unavailable-error.ts';

const usage = `Usage:
  keyring get <service> <account>   print the value and a newline
  keyring set <service> <account>   store the value from stdin, or from a hidden prompt on a terminal
  keyring del <service> <account>   delete the item

Exit codes: 0 done, 1 no such item, 2 the keyring cannot be reached, 64 usage, 70 another error.
`;

// sysexits(3): EX_USAGE and EX_SOFTWARE.
const exitCodes = {
  done: 0,
  absent: 1,
  unavailable: 2,
  usage: 64,
  failed: 70,
} as const;

async function secretFromInput(): Promise<string> {
  if (process.stdin.isTTY) {
    return read({ prompt: 'Password: ', silent: true, output: process.stderr });
  }
  return (await text(process.stdin)).replace(/\n$/, '');
}

async function run(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) {
    process.stdout.write(usage);
    return exitCodes.done;
  }
  const [verb, service, account, ...rest] = positionals;
  if (service === undefined || account === undefined || rest.length > 0) {
    process.stderr.write(usage);
    return exitCodes.usage;
  }
  const entry = new Entry(service, account);
  switch (verb) {
    case 'get': {
      const password = await entry.getPassword();
      if (password === undefined) return exitCodes.absent;
      process.stdout.write(`${password}\n`);
      return exitCodes.done;
    }
    case 'set':
      await entry.setPassword(await secretFromInput());
      return exitCodes.done;
    case 'del':
      return (await entry.deleteCredential())
        ? exitCodes.done
        : exitCodes.absent;
    default:
      process.stderr.write(usage);
      return exitCodes.usage;
  }
}

function isParseArgsError(error: unknown): boolean {
  return (
    error instanceof TypeError &&
    'code' in error &&
    typeof error.code === 'string' &&
    error.code.startsWith('ERR_PARSE_ARGS_')
  );
}

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (error) {
  if (isParseArgsError(error)) {
    process.stderr.write(usage);
    process.exitCode = exitCodes.usage;
  } else if (error instanceof KeyringUnavailableError) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = exitCodes.unavailable;
  } else {
    process.stderr.write(`${String(error)}\n`);
    process.exitCode = exitCodes.failed;
  }
}
