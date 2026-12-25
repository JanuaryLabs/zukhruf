import assert from 'node:assert/strict';

import { type Machine, ROOT } from './machine.ts';

/**
 * Makes `root` a tree with systemctl and its libraries, and `program` a
 * systemctl that runs in it. The tree has no unit file and no way to a
 * manager: a test adds the ones that it is about.
 */
export async function chrootSystemctl(
  machine: Machine,
  root: string,
  program: string,
): Promise<void> {
  const { exitCode, output } = await machine.exec({
    Cmd: [
      'sh',
      '-euc',
      `
        shared=$(find /usr/lib -name 'libsystemd-shared-*.so')
        libraries=$(ldd /usr/bin/systemctl $shared | grep -o '/[^ )]*' | grep -v ':$')
        mkdir -p "$1" "$(dirname "$2")"
        cp --parents --dereference $(printf '%s\\n' /usr/bin/systemctl $shared $libraries | sort -u) "$1"
        printf '#!/bin/sh\\nexec %s %s /usr/bin/systemctl "$@"\\n' "$(command -v chroot)" "$1" > "$2"
        chmod 755 "$2"
      `,
      'sh',
      root,
      program,
    ],
    ...ROOT,
  });
  assert.equal(exitCode, 0, output);
}
