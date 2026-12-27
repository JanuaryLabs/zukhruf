import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { parseEnv } from 'node:util';

import type { Tree } from '@nx/devkit';

import { isErrno } from '@zukhruf/fs';

import { envEntry } from './env-file.ts';

/** The env files of the workspace root, the committed one first: what a generator writes from a port is committed too. */
const rootEnvFiles = ['.env.example', '.env'];

/** Below the ports that Linux and macOS give to a socket that asks for any. */
const randomPort = () => randomInt(20_000, 30_000);

/** A port from 20000 to 29999 that is not in `taken` and that no process of this machine has now. */
export async function drawPort(
  taken: ReadonlySet<number>,
  random: () => number = randomPort,
): Promise<number> {
  for (;;) {
    const port = random();
    if (!taken.has(port) && (await isFree(port))) return port;
  }
}

async function isFree(port: number): Promise<boolean> {
  await using server = createServer();
  try {
    await once(server.listen({ host: '127.0.0.1', port }), 'listening');
    return true;
  } catch (error) {
    if (isTaken(error)) return false;
    throw error;
  }
}

/** Whether a listen failed because another program has the port. */
export function isTaken(error: unknown, platform = process.platform): boolean {
  return (
    isErrno(error, 'EADDRINUSE') ||
    // Windows answers it for a port that it keeps for itself. Elsewhere a sandbox answers it for each port.
    (platform === 'win32' && isErrno(error, 'EACCES'))
  );
}

/** The port that the root env files give the variable, or undefined when neither has a line for it. */
export function declaredHostPort(
  tree: Tree,
  variable: string,
): number | undefined {
  for (const path of rootEnvFiles) {
    const value = envEntry(tree.read(path, 'utf-8') ?? '', variable);
    if (value === undefined) continue;
    if (/^[1-9]\d{0,4}$/.test(value)) return Number(value);
    throw new Error(
      `${variable} in the root ${path} is ${JSON.stringify(value)}, which is no fixed port, and the generators write the port into other files too. Give it a port of this machine, or remove the line to get a free one.`,
    );
  }
  return undefined;
}

/** Each port that a `*_PORT` of the root env files gives out, with who has it. */
export function hostPorts(tree: Tree): Map<number, string> {
  return new Map(
    rootEnvFiles.flatMap((path) =>
      Object.entries(parseEnv(tree.read(path, 'utf-8') ?? ''))
        .filter(([key]) => key.endsWith('_PORT'))
        .map(([key, value]) => [Number(value), `${key} of ${path}`] as const),
    ),
  );
}

/**
 * The port of this machine that a service of compose.yml gets, for every
 * generator (ADR 0043): the one that the root env files or another file of the
 * workspace (`written`) has, the one asked for, or a drawn one. The caller
 * writes it into each file that names the address, and nothing changes it later.
 */
export async function hostPort(
  tree: Tree,
  {
    variable,
    written,
    asked,
    project,
  }: {
    variable: string;
    written?: number | undefined;
    asked?: number | undefined;
    /** Who gets the port, for the message about a port that another service has. */
    project: string;
  },
): Promise<number> {
  const own = declaredHostPort(tree, variable) ?? written;
  if (own !== undefined) return own;
  const taken = hostPorts(tree);
  if (asked === undefined) return drawPort(new Set(taken.keys()));
  const owner = taken.get(asked);
  if (owner !== undefined) {
    throw new Error(
      `${owner} has the port ${asked}, and two servers cannot listen on one port of this machine. Give ${project} another --port, or leave it out to get a free one.`,
    );
  }
  return asked;
}
