import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { Platform } from './process-listeners.ts';

const darwinRoots = [
  '/Applications',
  '/Library',
  '/Users',
  '/opt',
  '/usr/local',
];

/** The top-level folders of Linux that the operating system owns. */
const linuxSystemFolders = new Set([
  'nix',
  'proc',
  'sys',
  'dev',
  'run',
  'boot',
  'etc',
  'usr',
  'bin',
  'sbin',
  'lib',
  'lib64',
  'mnt',
  'media',
  'lost+found',
]);

/**
 * The folders where people and the programs they install keep files (today's
 * `roots.ts`): on macOS `/Applications`, `/Library`, `/Users`, `/opt` and
 * `/usr/local`; on Linux each folder or link at the top of `/` that the
 * operating system does not own, and `/usr/local`.
 */
export async function defaultRoots(platform: Platform): Promise<string[]> {
  if (platform === 'darwin') return [...darwinRoots];
  const topLevel = await readdir('/', { withFileTypes: true });
  return [
    ...topLevel
      .filter(
        (entry) =>
          (entry.isDirectory() || entry.isSymbolicLink()) &&
          !linuxSystemFolders.has(entry.name),
      )
      .map((entry) => join('/', entry.name)),
    '/usr/local',
  ];
}
