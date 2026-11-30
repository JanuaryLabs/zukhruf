// CPython 3.12's platform.platform() with its default arguments, which
// codecarbon 2.8.4 writes as the os of a run.
import { readFile } from 'node:fs/promises';
import { machine, release } from 'node:os';

import { Command } from '@zukhruf/process';

// What platform() reads: uname() (its processor from `uname -p`), the
// ProductVersion of mac_ver() and libc_ver() of the interpreter.
export type PlatformFacts = {
  readonly system: string;
  readonly release: string;
  readonly machine: string;
  readonly processor: string;
  readonly macRelease: string;
  readonly libc: string;
};

// platform(): the pieces of the string, by system. A Windows system is not
// ported: win32_ver reads the registry, so it takes the generic branch.
// The bits are 64bit and the linkage is empty, as architecture() gives for
// a 64-bit interpreter that is not ELF; Node runs on no 32-bit system.
export function platformOf(facts: PlatformFacts): string {
  const processor = facts.machine === facts.processor ? '' : facts.processor;
  if (facts.system === 'Darwin' && facts.macRelease !== '')
    return platformString(
      'macOS',
      facts.macRelease,
      facts.machine,
      processor,
      '64bit',
    );
  if (facts.system === 'Linux')
    return platformString(
      facts.system,
      facts.release,
      facts.machine,
      processor,
      'with',
      facts.libc,
    );
  return platformString(
    facts.system,
    facts.release,
    facts.machine,
    processor,
    '64bit',
  );
}

// _platform: the non-empty pieces joined by -, the characters that a file
// name cannot hold made -, unknown dropped, and the runs of - folded.
function platformString(...pieces: string[]): string {
  let platform = pieces
    .filter((piece) => piece.length > 0)
    .map((piece) => piece.trim())
    .join('-')
    .replaceAll(' ', '_')
    .replace(/[/\\:;"()]/g, '-')
    .replaceAll('unknown', '');
  platform = platform.replace(/-{2,}/g, '-');
  return platform.replace(/-+$/, '');
}

// The facts of this machine: os.uname(), `uname -p`, SystemVersion.plist on
// macOS and the glibc of the process on Linux.
export async function platformFacts(): Promise<PlatformFacts> {
  return {
    system: unameSystem(),
    release: release(),
    machine: machine(),
    processor: await unameProcessor(),
    macRelease: process.platform === 'darwin' ? await macRelease() : '',
    libc: process.platform === 'linux' ? glibc() : '',
  };
}

function unameSystem(): string {
  if (process.platform === 'darwin') return 'Darwin';
  if (process.platform === 'linux') return 'Linux';
  if (process.platform === 'win32') return 'Windows';
  return process.platform;
}

// _Processor.from_subprocess: `uname -p`, or nothing when it fails. Python
// finds uname in PATH; here it is /usr/bin/uname.
async function unameProcessor(): Promise<string> {
  try {
    const run = await new Command('/usr/bin/uname', ['-p'], {
      env: {},
      clock: globalThis,
    }).run();
    return run.exitCode === 0 ? run.stdout.trim() : '';
  } catch {
    return '';
  }
}

// mac_ver()[0]: the ProductVersion of SystemVersion.plist, or nothing.
async function macRelease(): Promise<string> {
  try {
    const plist = await readFile(
      '/System/Library/CoreServices/SystemVersion.plist',
      'utf8',
    );
    return (
      /<key>ProductVersion<\/key>\s*<string>([^<]*)<\/string>/.exec(
        plist,
      )?.[1] ?? ''
    );
  } catch {
    return '';
  }
}

// libc_ver(): glibc and its version. Python reads the version from the
// interpreter's file; Node's report gives the glibc that the process runs
// with. Without glibc it is empty.
function glibc(): string {
  const report = process.report.getReport();
  const header: unknown = 'header' in report ? report.header : null;
  const version =
    typeof header === 'object' &&
    header !== null &&
    'glibcVersionRuntime' in header &&
    typeof header.glibcVersionRuntime === 'string'
      ? header.glibcVersionRuntime
      : '';
  return version === '' ? '' : `glibc${version}`;
}
