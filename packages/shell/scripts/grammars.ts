// Writes src/grammars.generated.ts, the option grammar of each wrapper, from the getopt
// call and the `struct option` array of its owner's C source, each pinned by its owner's
// ref and its sha256. A wrapper with a GNU and a BSD owner gets the union of both; an
// option whose argument the two read differently is left out, so the walk refuses it.
// `--check` writes nothing: it fails when the file differs from what the pinned sources
// give, and when an owner has a release newer than its pin whose option tables differ.
import { hash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { format, resolveConfig } from 'prettier';

import { Backoff } from '@zukhruf/async';
import { Command } from '@zukhruf/process';

import type { Argument, Grammar, LongOption } from '../src/getopt.ts';
import { nth } from '../src/nth.ts';

// Where an owner's sources live and how its releases are found: `ref` is the pinned tag
// or commit and `label` names it in the generated file. `releases` reads the owner's
// newest release from its git repository: the newest tag `tags` matches, by the numbers
// in it, newer than the `release` the pin holds; or the head of a repository that has no
// release tags (OpenBSD's mirror, whose -current ships), newer when it is another commit.
// `repositories` and `urls` list the owner's host first and then a mirror, tried when the
// host before it does not answer: a mirror serves the same tags, checked by the same sha256.
interface Owner {
  readonly name: string;
  readonly ref: string;
  readonly label: string;
  readonly repositories: readonly [string, ...string[]];
  readonly releases:
    | { readonly kind: 'tags'; readonly tags: RegExp; readonly release: string }
    | { readonly kind: 'head' };
  readonly urls: readonly [Url, ...Url[]];
}
type Url = (ref: string, file: string) => string;

// A C file of an owner and how to read it: `dialect` says whose getopt reads it (glibc
// permutes unless the optstring starts with `+`; BSD's never does), `defined` and
// `undefined` decide the preprocessor conditions around what is read, and `optstring`
// and `longopts` name the variables a getopt call reads through a variable of its own.
interface Source {
  readonly owner: Owner;
  readonly file: string;
  readonly sha256: string;
  readonly dialect: 'gnu' | 'bsd';
  readonly defined?: readonly string[];
  readonly undefined?: readonly string[];
  readonly optstring?: string;
  readonly longopts?: string;
}

const github =
  (repository: string): Url =>
  (ref, file) =>
    `https://raw.githubusercontent.com/${repository}/${ref}/${file}`;
const savannah =
  (repository: string): Url =>
  (ref, file) =>
    `https://cgit.git.savannah.gnu.org/cgit/${repository}.git/plain/${file}?h=${ref}`;
const RELEASE = /^v\d+(?:\.\d+)+$/;

// timeout -q/--quiet (2026-11-29) is in no release yet: coreutils is pinned on master.
const COREUTILS_MASTER = 'ea11dff2cb0fdb7c1f1c401748bd4bf66e2b7460';
const COREUTILS: Owner = {
  name: 'GNU coreutils',
  ref: COREUTILS_MASTER,
  label: `master ${COREUTILS_MASTER.slice(0, 8)}, after 9.12`,
  repositories: ['https://github.com/coreutils/coreutils'],
  releases: { kind: 'tags', tags: RELEASE, release: 'v9.12' },
  urls: [github('coreutils/coreutils')],
};
const UTIL_LINUX: Owner = {
  name: 'util-linux',
  ref: 'v2.42.4',
  label: 'v2.42.4',
  repositories: ['https://github.com/util-linux/util-linux'],
  releases: { kind: 'tags', tags: RELEASE, release: 'v2.42.4' },
  urls: [github('util-linux/util-linux')],
};
const SHELL_CMDS: Owner = {
  name: 'Apple shell_cmds',
  ref: 'shell_cmds-329',
  label: 'shell_cmds-329',
  repositories: ['https://github.com/apple-oss-distributions/shell_cmds'],
  releases: {
    kind: 'tags',
    tags: /^shell_cmds-\d+(?:\.\d+)*$/,
    release: 'shell_cmds-329',
  },
  urls: [github('apple-oss-distributions/shell_cmds')],
};
const SUDO: Owner = {
  name: 'sudo',
  ref: 'v1.9.17p2',
  label: 'v1.9.17p2',
  repositories: ['https://github.com/sudo-project/sudo'],
  releases: {
    kind: 'tags',
    tags: /^v\d+\.\d+\.\d+(?:p\d+)?$/,
    release: 'v1.9.17p2',
  },
  urls: [github('sudo-project/sudo')],
};
const FINDUTILS: Owner = {
  name: 'GNU findutils',
  ref: 'v4.11.0',
  label: 'v4.11.0',
  repositories: [
    'https://git.savannah.gnu.org/git/findutils.git',
    'https://github.com/GitMirroring/findutils',
  ],
  releases: { kind: 'tags', tags: RELEASE, release: 'v4.11.0' },
  urls: [savannah('findutils'), github('GitMirroring/findutils')],
};
const PROCPS: Owner = {
  name: 'procps-ng',
  ref: 'v4.0.8',
  label: 'v4.0.8',
  repositories: ['https://gitlab.com/procps-ng/procps.git'],
  releases: { kind: 'tags', tags: RELEASE, release: 'v4.0.8' },
  urls: [
    (ref, file) => `https://gitlab.com/procps-ng/procps/-/raw/${ref}/${file}`,
  ],
};
const OPENSSH: Owner = {
  name: 'OpenSSH portable',
  ref: 'V_10_6_P2',
  label: 'V_10_6_P2',
  repositories: ['https://github.com/openssh/openssh-portable'],
  releases: { kind: 'tags', tags: /^V_\d+_\d+_P\d+$/, release: 'V_10_6_P2' },
  urls: [github('openssh/openssh-portable')],
};
const GNU_TIME: Owner = {
  name: 'GNU time',
  ref: 'v1.10',
  label: 'v1.10',
  repositories: [
    'https://git.savannah.gnu.org/git/time.git',
    'https://github.com/GitMirroring/time',
  ],
  releases: { kind: 'tags', tags: RELEASE, release: 'v1.10' },
  urls: [savannah('time'), github('GitMirroring/time')],
};
const OPENBSD_HEAD = '294b4cefaa40ddcd0cdbdb4be34bf3e3bf5af810';
const OPENBSD: Owner = {
  name: 'OpenBSD',
  ref: OPENBSD_HEAD,
  label: `src ${OPENBSD_HEAD.slice(0, 8)}`,
  repositories: ['https://github.com/openbsd/src'],
  releases: { kind: 'head' },
  urls: [github('openbsd/src')],
};
const POWER_MANAGEMENT: Owner = {
  name: 'Apple PowerManagement',
  ref: 'PowerManagement-1846.120.8.0.1',
  label: 'PowerManagement-1846.120.8.0.1',
  repositories: ['https://github.com/apple-oss-distributions/PowerManagement'],
  releases: {
    kind: 'tags',
    tags: /^PowerManagement-\d+(?:\.\d+)*$/,
    release: 'PowerManagement-1846.120.8.0.1',
  },
  urls: [github('apple-oss-distributions/PowerManagement')],
};

const coreutils = (file: string, sha256: string): Source => ({
  owner: COREUTILS,
  file: `src/${file}`,
  sha256,
  dialect: 'gnu',
});
const utilLinux = (file: string, sha256: string): Source => ({
  owner: UTIL_LINUX,
  file,
  sha256,
  dialect: 'gnu',
});
const apple = (
  file: string,
  sha256: string,
  more: Partial<Source> = {},
): Source => ({
  owner: SHELL_CMDS,
  file,
  sha256,
  dialect: 'bsd',
  defined: ['__APPLE__'],
  ...more,
});

// The headers whose macros the sources use: coreutils' GETOPT_HELP_OPTION_DECL and
// GETOPT_VERSION_OPTION_DECL, its --help and --version.
const HEADERS: readonly Source[] = [
  coreutils(
    'system.h',
    '98c78b7b4962c66245b92a1bccbe30b92d38d6dde9c4edd6fbbd8ef8f365f573',
  ),
];

const WRAPPERS: ReadonlyMap<string, readonly Source[]> = new Map([
  [
    'env',
    [
      coreutils(
        'env.c',
        '75e43dcea0159a9ebf1ed6f9d4a2183be496d61800c35dec078d9cc101c31f80',
      ),
      apple(
        'env/env.c',
        'ce3d7648be3a82e0cf5f5cf5f75c1605027871781e3b1465b41492571a68f723',
      ),
    ],
  ],
  [
    'nice',
    [
      coreutils(
        'nice.c',
        '8d7c2d7dc4c5bafcb0d9ba6a1915d6e2b046d4648421564cd305948b505bc1e5',
      ),
      apple(
        'nice/nice.c',
        '9c32b186af6b63c21ed1381600a5df5db0d6f1925b36a0263d4f5fd1a1c6fb97',
      ),
    ],
  ],
  [
    'timeout',
    [
      coreutils(
        'timeout.c',
        '9e883138e64b3bda9b15896adc051c08e8bf9d53e5d29280ced2bd2e44389b44',
      ),
    ],
  ],
  [
    'stdbuf',
    [
      coreutils(
        'stdbuf.c',
        'bae4043bc2eeb24794c181775fa51e0cbaf4154c343e68f1ec911149e24bfa50',
      ),
      apple(
        'stdbuf/stdbuf.c',
        '9a2a72f86a6b4a2bf65b5df7ce8913e8903e0f800d9217e6dc6513e691c9c96f',
      ),
    ],
  ],
  [
    'chroot',
    [
      coreutils(
        'chroot.c',
        '088e51c8aa1550cbf43c83e3f4b4bc21a850675fd5f704836dbe3e28f2071512',
      ),
      apple(
        'chroot/chroot.c',
        '588517d32625f8df4bf557d8d37ac614a0c3d0c2def61bb0af4bd0d2a177ae28',
      ),
    ],
  ],
  [
    'nohup',
    [
      coreutils(
        'nohup.c',
        '8c7a16ce11cbfb91c363ec33f6b8a29fd42c395e318f59539bafd2741cb39265',
      ),
      apple(
        'nohup/nohup.c',
        '4b532541d91245c9d0c26983d012fbf395b7e22f31698370cb2f6605c3a5b93d',
      ),
    ],
  ],
  [
    'setsid',
    [
      utilLinux(
        'sys-utils/setsid.c',
        'e440a53d9a7372fc9526f21e4e341ba75a25bb9f114d1902fcc463c212b252f6',
      ),
    ],
  ],
  [
    'flock',
    [
      utilLinux(
        'sys-utils/flock.c',
        'ef803f1cb65b1dfa15ebeb6c34233ae09fd8efb9130ecc8bd6ce0c595a1b9395',
      ),
    ],
  ],
  [
    'ionice',
    [
      utilLinux(
        'schedutils/ionice.c',
        '8850226cfc99131d613179fab145c65e0d0420d3ecb64658bb0b194980feaf89',
      ),
    ],
  ],
  [
    'script',
    [
      utilLinux(
        'term-utils/script.c',
        'cd22e63f2bac58634c0be6e98675a383cb54881913baaf4d70bcacfc2bb01d04',
      ),
      apple(
        'script/script.c',
        '90d15bffd032a68732a31bfc29dba91ac47117dcf112044d6d516e90fdf787c3',
        { undefined: ['ENABLE_FILEMON'] },
      ),
    ],
  ],
  [
    'su',
    [
      utilLinux(
        'login-utils/su-common.c',
        '60791a8ffe8909fed9ea82187a18c1ed516c293e479fbdf58bb7529b62027e64',
      ),
      apple(
        'su/su.c',
        '30a5f5275df4cb2ffbcd41dc68d4bd2ba13cfaf3162c76c5cf03a96b12da5f4f',
      ),
    ],
  ],
  [
    'sudo',
    [
      {
        owner: SUDO,
        file: 'src/parse_args.c',
        sha256:
          '1b7727d6a85c122916225dd195f6f7179cba9bd0710be6373ed00973237e52d6',
        dialect: 'gnu',
        optstring: 'sudo_short_opts',
        longopts: 'sudo_long_opts',
      },
    ],
  ],
  [
    'xargs',
    [
      {
        owner: FINDUTILS,
        file: 'xargs/xargs.c',
        sha256:
          '7bd9374c030fdc420885a9b7ab30e4c70e4ee0a09c835cba0dd87369c887503e',
        dialect: 'gnu',
      },
      apple(
        'xargs/xargs.c',
        '17fe80d72e54c6be26c952ac75208b814193a12a18a0967f13c52a9030604390',
      ),
    ],
  ],
  [
    'watch',
    [
      {
        owner: PROCPS,
        file: 'src/watch.c',
        sha256:
          'e5f5603f7fe9a9adb6f09e5d98a04c54c9e0cd299641fc939990a1d80841ec2c',
        dialect: 'gnu',
      },
    ],
  ],
  [
    'ssh',
    [
      {
        // OpenSSH reads its options with the BSD getopt of openbsd-compat.
        owner: OPENSSH,
        file: 'ssh.c',
        sha256:
          '3ebc245466a9b4515eadf9b9eafbbf20a9a8c1a0a43a257dfe815ed01ca28f99',
        dialect: 'bsd',
      },
    ],
  ],
  [
    'time',
    [
      {
        owner: GNU_TIME,
        file: 'src/time.c',
        sha256:
          '64f6e009e1ae32a77244e2781322f78fb8043af15cf8ac973afbaea2369fee44',
        dialect: 'gnu',
      },
      apple(
        'time/time.c',
        'bc8bc1b08744b1beae26390d5cc643c00bd4f2f439b2fd7dbee3760f5d1f3c51',
      ),
    ],
  ],
  [
    'doas',
    [
      {
        owner: OPENBSD,
        file: 'usr.bin/doas/doas.c',
        sha256:
          'c1363f49837ac6fdc054e66779d63a6cdc440461716b2ca89ab88f3296a75fc1',
        dialect: 'bsd',
      },
    ],
  ],
  [
    'caffeinate',
    [
      {
        owner: POWER_MANAGEMENT,
        file: 'caffeinate/caffeinate.c',
        sha256:
          '3d4fe1d24dfe0add353c807f7aecc6726dbaf006ae0d31477822d3eba7619155',
        dialect: 'bsd',
      },
    ],
  ],
]);

// The pinned sources, by sha256, in the user's cache folder.
const CACHE = join(
  process.env['XDG_CACHE_HOME'] ?? join(homedir(), '.cache'),
  'zukhruf-shell-grammars',
);

// The source's address on its owner's host, which names it in messages.
const url = (source: Source) =>
  source.owner.urls[0](source.owner.ref, source.file);

// The pinned source's text, from the cache when its bytes still hash to the pin, else
// from the network.
async function text(source: Source): Promise<string> {
  const file = join(CACHE, source.sha256);
  try {
    const cached = await readFile(file);
    if (hash('sha256', cached, 'hex') === source.sha256)
      return cached.toString('utf8');
  } catch (error) {
    if (!(Error.isError(error) && 'code' in error && error.code === 'ENOENT'))
      throw error;
  }
  const body = await download(source);
  const sha256 = hash('sha256', body, 'hex');
  if (sha256 !== source.sha256)
    throw new Error(
      `${url(source)}: sha256 ${sha256}, pinned ${source.sha256}`,
    );
  await mkdir(CACHE, { recursive: true });
  await writeFile(file, body);
  return body.toString('utf8');
}

// A failure that may pass when the same request is sent again, after `after` ms when the
// host said so (Retry-After).
class Transient extends Error {
  readonly after: number | undefined;

  constructor(message: string, after?: number, options?: ErrorOptions) {
    super(message, options);
    this.after = after;
  }
}

// A host that gave no answer, after its retries: its mirror is tried next.
class Unanswered extends Error {}

// What is tried again is what curl --retry, npm's make-fetch-happen and GitHub Actions'
// tool-cache agree may pass on a second try: a timeout, a reset or refused connection,
// the resolver's EAI_AGAIN, HTTP 408, 429 and any 5xx. Any other 4xx fails at once, and so
// does a sha256 that is not the pin, which a mirror cannot change. A failure to connect
// that is no retry's (ENOTFOUND, ENETUNREACH) goes to the next host without one. Each
// wait doubles from one second, up to 30 seconds, with equal jitter (AWS); a host gets
// two minutes in all, as curl's --retry-max-time gives, each try 30 seconds, and a
// Retry-After past the two minutes ends it.
const RETRIED = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);
const RETRIED_STATUS = (status: number) =>
  status === 408 || status === 429 || status >= 500;
const BUDGET = 120_000;
const ATTEMPT = 30_000;
const BACKOFF = new Backoff({
  initial: 1000,
  multiplier: 2,
  max: 30_000,
  jitter: { kind: 'equal' },
});

async function retried<T>(name: string, attempt: () => Promise<T>): Promise<T> {
  const start = performance.now();
  for (let retries = 0; ; retries += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof Transient)) throw error;
      const wait = error.after ?? BACKOFF.duration(retries);
      if (performance.now() - start + wait > BUDGET)
        throw new Unanswered(`${name}: ${error.message}`, { cause: error });
      console.warn(
        `${name}: ${error.message}; again in ${String(Math.round(wait))} ms`,
      );
      await setTimeout(wait);
    }
  }
}

// The first answer of `hosts`, each tried with its retries, the next one when it gives none.
async function mirrored<T>(
  hosts: readonly [string, ...string[]],
  attempt: (host: string) => Promise<T>,
): Promise<T> {
  const unanswered: Unanswered[] = [];
  for (const host of hosts)
    try {
      return await retried(host, () => attempt(host));
    } catch (error) {
      if (!(error instanceof Unanswered)) throw error;
      unanswered.push(error);
      console.warn(error.message);
    }
  throw new AggregateError(unanswered, `${hosts.join(', ')} gave no answer`);
}

// Retry-After's wait in ms, given in seconds or as an HTTP date (RFC 9110 10.2.3).
function retryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const wait = /^\d+$/.test(value.trim())
    ? Number(value) * 1000
    : Date.parse(value) - Date.now();
  return Number.isNaN(wait) ? undefined : Math.max(0, wait);
}

// The fetch error's code, from undici's cause, or a timeout's name.
function networkCode(error: unknown): string | undefined {
  if (Error.isError(error) && error.name === 'TimeoutError') return error.name;
  if (!(error instanceof TypeError)) return undefined;
  const { cause } = error;
  return Error.isError(cause) &&
    'code' in cause &&
    typeof cause.code === 'string'
    ? cause.code
    : undefined;
}

// The source's bytes at `ref`, from its owner's host or a mirror.
async function download(
  source: Source,
  ref = source.owner.ref,
): Promise<Buffer> {
  const [host, ...mirrors] = source.owner.urls;
  return mirrored(
    [host(ref, source.file), ...mirrors.map((at) => at(ref, source.file))],
    async (address) => {
      try {
        const response = await fetch(address, {
          signal: AbortSignal.timeout(ATTEMPT),
        });
        if (response.ok) return Buffer.from(await response.arrayBuffer());
        const status = `HTTP ${String(response.status)}`;
        if (!RETRIED_STATUS(response.status))
          throw new Error(`${address}: ${status}`);
        throw new Transient(
          status,
          retryAfter(response.headers.get('retry-after')),
        );
      } catch (error) {
        const code = networkCode(error);
        if (code === undefined) throw error;
        if (code === 'TimeoutError' || RETRIED.has(code))
          throw new Transient(code, undefined, { cause: error });
        throw new Unanswered(`${address}: ${code}`, { cause: error });
      }
    },
  );
}

// The lines the preprocessor keeps for the source's decided symbols. A line under a
// condition the source does not decide is kept as `undefined`: what is read from it
// throws, naming the condition.
function preprocess(code: string, source: Source): (string | undefined)[] {
  const truth = (condition: string): boolean | undefined => {
    const match = /^(!)?\s*(?:defined\s*(?:\(\s*)?(\w+)\s*\)?|(\w+))$/.exec(
      condition.trim(),
    );
    const name = match?.[2] ?? match?.[3];
    if (match === null || name === undefined) return undefined;
    let value: boolean;
    if (source.defined?.includes(name)) value = true;
    else if (source.undefined?.includes(name)) value = false;
    else return undefined;
    return value !== (match[1] === '!');
  };
  // Each open condition: whether its branch so far is kept, and whether one was.
  const stack: { kept: boolean | undefined; taken: boolean | undefined }[] = [];
  const kept = () =>
    stack.reduce<boolean | undefined>(
      (all, { kept }) =>
        all === false || kept === false ? false : all && kept,
      true,
    );
  return code.split('\n').map((line): string | undefined => {
    const directive = /^\s*#\s*(if|ifdef|ifndef|elif|else|endif)\b(.*)$/.exec(
      line,
    );
    if (directive === null) {
      const state = kept();
      return state === true ? line : state === false ? '' : undefined;
    }
    const name = nth(directive, 1);
    const rest = nth(directive, 2);
    const condition = rest.replace(/\/\*.*?\*\/|\/\/.*$/g, '').trim();
    if (name === 'if' || name === 'ifdef' || name === 'ifndef') {
      const value =
        name === 'if'
          ? truth(condition)
          : name === 'ifdef'
            ? truth(`defined(${condition})`)
            : truth(`!defined(${condition})`);
      stack.push({ kept: value, taken: value });
    } else if (name === 'elif') {
      const top = nth(stack, stack.length - 1);
      const value = top.taken === true ? false : truth(condition);
      stack[stack.length - 1] = {
        kept: value,
        taken: top.taken === true || value === true ? true : undefined,
      };
    } else if (name === 'else') {
      const top = nth(stack, stack.length - 1);
      const value = top.taken === undefined ? undefined : !top.taken;
      stack[stack.length - 1] = { kept: value, taken: true };
    } else stack.pop();
    return '';
  });
}

const ESCAPES: Record<string, string> = {
  t: '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
  '0': '\0',
};

const unescape = (literal: string): string =>
  literal.replace(/\\(.)/g, (_, c: string) => ESCAPES[c] ?? c);

// The macros of the file and its headers that expand to text: `#define NAME …`, with
// its continuation lines.
function macros(code: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const define of code
    .replace(/\\\n/g, ' ')
    .matchAll(/^\s*#\s*define\s+(\w+)\s+(\S.*)$/gm))
    found.set(nth(define, 1), nth(define, 2).trim());
  return found;
}

// The text of a C string made of literals and macros that expand to literals.
function cString(expression: string, defines: Map<string, string>): string {
  let out = '';
  for (const [token, literal] of expression.matchAll(
    /"((?:[^"\\]|\\.)*)"|\w+/g,
  )) {
    if (literal !== undefined) out += unescape(literal);
    else {
      const body = defines.get(token);
      if (body === undefined) throw new Error(`no macro ${token}`);
      out += cString(body, defines);
    }
  }
  return out;
}

const ARGUMENTS: Record<string, Argument> = {
  no_argument: 'none',
  '0': 'none',
  required_argument: 'required',
  '1': 'required',
  optional_argument: 'optional',
  '2': 'optional',
};

// The entries of the `struct option` array `name`, its macros expanded.
function longOptions(
  code: string,
  name: string,
  defines: Map<string, string>,
): LongOption[] {
  const array = new RegExp(
    String.raw`struct\s+option\s+(?:const\s+)?${name}\s*\[\s*\]\s*=\s*\{([\s\S]*?)\n\s*\}\s*;`,
  ).exec(code);
  if (array === null) throw new Error(`no struct option ${name}[]`);
  const options: LongOption[] = [];
  for (const entry of nth(array, 1).matchAll(/\{([^{}]*)\}/g)) {
    const fields = nth(entry, 1)
      .split(',')
      .flatMap((field) => {
        const macro = defines.get(field.trim());
        return macro === undefined ? [field] : macro.split(',');
      })
      .map((field) => field.trim());
    const literal = /^"(.*)"$/.exec(fields[0] ?? '');
    if (literal === null) continue;
    const arg = ARGUMENTS[fields[1] ?? ''];
    if (arg === undefined)
      throw new Error(`${name}: has_arg ${String(fields[1])}`);
    const alias = /^'(.)'$/.exec(fields[3] ?? '')?.[1];
    options.push({
      name: nth(literal, 1),
      arg,
      ...(alias === undefined ? {} : { alias }),
    });
  }
  return options;
}

// The grammar the source's getopt call reads.
function grammar(
  lines: readonly (string | undefined)[],
  source: Source,
  headers: Map<string, string>,
): Grammar {
  const code = lines.map((line) => line ?? '\u0000').join('\n');
  const clean = code.replace(/\/\*[\s\S]*?\*\//g, ' ');
  const defines = new Map([...headers, ...macros(clean)]);
  if (/parse_gnu_standard_options_only\s*\(/.test(clean))
    return {
      short: '',
      long: [
        { name: 'help', arg: 'none' },
        { name: 'version', arg: 'none' },
      ],
      permute: false,
    };
  const calls = [
    ...clean.matchAll(
      /\bgetopt(_long)?\s*\(\s*\w+\s*,\s*\w+\s*,\s*((?:"(?:[^"\\]|\\.)*"\s*|\w+\b\s*)+)(?:,\s*(\w+)\s*,[^)]*)?\)/g,
    ),
  ];
  if (calls.length !== 1)
    throw new Error(`${url(source)}: ${String(calls.length)} getopt calls`);
  const found = nth(calls, 0);
  const [call, long, , longName] = found;
  const expression = nth(found, 2);
  if (call.includes('\u0000'))
    throw new Error(`${url(source)}: an undecided condition holds the call`);
  let optstring: string;
  if (/^\w+$/.test(expression.trim())) {
    const variable = source.optstring ?? expression.trim();
    const value =
      new RegExp(
        String.raw`\b${variable}\s*(?:\[\s*\])?\s*=\s*((?:"(?:[^"\\]|\\.)*"\s*|\w+\s*)+);`,
      ).exec(clean)?.[1] ?? defines.get(variable);
    if (value === undefined) throw new Error(`no optstring ${variable}`);
    optstring = cString(value, defines);
  } else optstring = cString(expression, defines);
  // A leading `+` keeps the options before the first operand (glibc; FreeBSD's
  // getopt_long, whose plain getopt never permutes), and a leading `:` silences errors.
  // A leading `-` is glibc's in-order mode, but a letter for BSD's getopt: the word `-`.
  const permute = source.dialect === 'gnu' && !optstring.startsWith('+');
  optstring = optstring
    .replace(source.dialect === 'gnu' ? /^[+-]?:?/ : /^\+?:?/, '')
    .replace('W;', '');
  const array = source.longopts ?? longName;
  if (long !== undefined && array === undefined)
    throw new Error(`${url(source)}: getopt_long names no options`);
  const options =
    long === undefined || array === undefined
      ? []
      : longOptions(clean, array, defines);
  if (JSON.stringify(options).includes('\u0000'))
    throw new Error(`${url(source)}: an undecided condition holds an option`);
  return { short: optstring, long: options, permute };
}

// What each letter of an optstring takes.
function letters(short: string): Map<string, Argument> {
  const out = new Map<string, Argument>();
  for (const match of short.matchAll(/([^:])(:{0,2})/g)) {
    const colons = nth(match, 2);
    out.set(
      nth(match, 1),
      colons === '' ? 'none' : colons === ':' ? 'required' : 'optional',
    );
  }
  return out;
}

const COLONS: Record<Argument, string> = {
  none: '',
  required: ':',
  optional: '::',
  'unless-option': ';',
};

// The union of two owners' grammars: an option both have with another argument is
// left out, and the walk reads it as an option it does not know.
function union(grammars: readonly Grammar[]): Grammar {
  const short = new Map<string, Argument | null>();
  const long = new Map<string, LongOption | null>();
  for (const grammar of grammars) {
    for (const [letter, arg] of letters(grammar.short)) {
      const known = short.get(letter);
      short.set(letter, known === undefined || known === arg ? arg : null);
    }
    for (const option of grammar.long) {
      const known = long.get(option.name);
      long.set(
        option.name,
        known === undefined ||
          (known !== null &&
            known.arg === option.arg &&
            known.alias === option.alias)
          ? option
          : null,
      );
    }
  }
  const { permute } = nth(grammars, 0);
  return {
    short: [...short]
      .flatMap(([letter, arg]) => (arg === null ? [] : [letter + COLONS[arg]]))
      .join(''),
    long: [...long.values()]
      .filter((option) => option !== null)
      .sort((a, b) => a.name.localeCompare(b.name)),
    // GNU getopt permutes and BSD's does not: where the owners differ, a word that looks
    // like an option after an operand may be either, and the walk refuses it.
    permute: grammars.every((grammar) => grammar.permute === permute)
      ? permute
      : 'owners-differ',
  };
}

const constant = (name: string) => name.toUpperCase();

// The text of a source, as the pin holds it or at another ref of its owner.
type Reader = (source: Source) => Promise<string>;

// The union grammar of each wrapper from the sources `read` gives.
async function grammarsOf(read: Reader): Promise<Map<string, Grammar>> {
  const headers = new Map<string, string>();
  for (const header of HEADERS)
    for (const [name, body] of macros(await read(header)))
      headers.set(name, body);
  const out = new Map<string, Grammar>();
  for (const [wrapper, sources] of WRAPPERS) {
    const grammars: Grammar[] = [];
    for (const source of sources)
      try {
        grammars.push(
          grammar(preprocess(await read(source), source), source, headers),
        );
      } catch (error) {
        throw new Error(`${url(source)} could not be read`, { cause: error });
      }
    out.set(wrapper, union(grammars));
  }
  return out;
}

async function render(grammars: Map<string, Grammar>): Promise<string> {
  const parts = [
    "// Generated by scripts/grammars.ts from the getopt calls of the owners' sources; run",
    '// `npx nx run shell:grammars` to write it again. Do not edit.',
    "import type { Grammar } from './getopt.ts';",
  ];
  for (const [wrapper, sources] of WRAPPERS)
    parts.push(
      '',
      ...sources.map(({ owner }) => `// ${owner.name} ${owner.label}`),
      `export const ${constant(wrapper)} = ${JSON.stringify(grammars.get(wrapper))} as const satisfies Grammar;`,
    );
  return format(parts.join('\n'), {
    ...(await resolveConfig(FILE)),
    filepath: FILE,
  });
}

// The numbers of a release's name, compared from the left: v1.9.17p2 is 1, 9, 17, 2.
function newer(a: string, b: string): boolean {
  const numbers = (tag: string) => (tag.match(/\d+/g) ?? []).map(Number);
  const [x, y] = [numbers(a), numbers(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i += 1)
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

// The owner's release newer than its pin, read with git ls-remote, or null. git names a
// failed HTTP answer by its status; one the download does not try again fails at once.
async function newestRelease(owner: Owner): Promise<string | null> {
  const stdout = await mirrored(owner.repositories, async (repository) => {
    let listed;
    try {
      listed = await new Command(
        'git',
        owner.releases.kind === 'tags'
          ? ['ls-remote', '--tags', '--refs', repository]
          : ['ls-remote', repository, 'HEAD'],
        {
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
          clock: globalThis,
        },
      ).run({ signal: AbortSignal.timeout(ATTEMPT) });
    } catch (error) {
      if (Error.isError(error) && error.name === 'TimeoutError')
        throw new Transient('git ls-remote timed out', undefined, {
          cause: error,
        });
      throw error;
    }
    if (listed.exitCode === 0) return listed.stdout;
    const status = /returned error: (\d{3})/.exec(listed.output)?.[1];
    if (status !== undefined && !RETRIED_STATUS(Number(status)))
      throw new Error(`git ls-remote ${repository}: ${listed.output}`);
    throw new Transient(`git ls-remote: ${listed.output.trim()}`);
  });
  const refs = stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t'));
  if (owner.releases.kind === 'head') {
    const head = refs[0]?.[0];
    if (head === undefined)
      throw new Error(`${owner.repositories[0]}: no HEAD`);
    return head === owner.ref ? null : head;
  }
  const { tags, release } = owner.releases;
  const newest = refs
    .map(([, ref]) => ref?.replace(/^refs\/tags\//, '') ?? '')
    .filter((tag) => tags.test(tag))
    .reduce((best, tag) => (newer(tag, best) ? tag : best), release);
  return newest === release ? null : newest;
}

const describe = (option: LongOption | undefined) =>
  option === undefined
    ? 'absent'
    : `${option.arg}${option.alias === undefined ? '' : ` -${option.alias}`}`;

// The options whose grammar differs between two grammars of a wrapper.
function changes(before: Grammar, after: Grammar): string[] {
  const out: string[] = [];
  const [a, b] = [letters(before.short), letters(after.short)];
  for (const letter of new Set([...a.keys(), ...b.keys()]))
    if (a.get(letter) !== b.get(letter))
      out.push(
        `-${letter}: ${a.get(letter) ?? 'absent'} → ${b.get(letter) ?? 'absent'}`,
      );
  const named = (grammar: Grammar) =>
    new Map(grammar.long.map((option) => [option.name, option]));
  const [x, y] = [named(before), named(after)];
  for (const name of new Set([...x.keys(), ...y.keys()]))
    if (describe(x.get(name)) !== describe(y.get(name)))
      out.push(
        `--${name}: ${describe(x.get(name))} → ${describe(y.get(name))}`,
      );
  if (before.permute !== after.permute)
    out.push(`permute: ${String(before.permute)} → ${String(after.permute)}`);
  return out;
}

function held<K, V>(entries: ReadonlyMap<K, V>, key: K): V {
  const value = entries.get(key);
  if (value === undefined) throw new Error('a source or a wrapper is missing');
  return value;
}

// Fails when an owner has a release newer than its pin whose sources give other options:
// the grammar of each wrapper is generated again with that owner's sources at the
// release, downloaded and held in memory, and the others as pinned.
async function drift(pinned: Map<string, Grammar>): Promise<void> {
  const allSources = [...HEADERS, ...[...WRAPPERS.values()].flat()];
  const owners = new Set(allSources.map(({ owner }) => owner));
  for (const owner of owners) {
    const release = await newestRelease(owner);
    const sources = allSources.filter((source) => source.owner === owner);
    const bodies =
      release === null
        ? null
        : new Map(
            await Promise.all(
              sources.map(
                async (source) =>
                  [source, await download(source, release)] as const,
              ),
            ),
          );
    // A repository followed by its head moves with every commit of another file.
    if (
      release === null ||
      bodies === null ||
      sources.every(
        (source) =>
          hash('sha256', held(bodies, source), 'hex') === source.sha256,
      )
    ) {
      console.log(
        release === null
          ? `${owner.name}: ${owner.label} holds the newest release`
          : `${owner.name}: ${release} has the pinned sources`,
      );
      continue;
    }
    const fresh = await grammarsOf(async (source) =>
      source.owner === owner
        ? held(bodies, source).toString('utf8')
        : text(source),
    );
    const changed = [...pinned].flatMap(([wrapper, grammar]) =>
      changes(grammar, held(fresh, wrapper)).map(
        (change) => `${wrapper} ${change}`,
      ),
    );
    if (changed.length === 0) {
      console.log(
        `${owner.name}: ${release} is newer than ${owner.label}, with the same options; move the pin`,
      );
      continue;
    }
    console.error(
      `${owner.name} ${release} is newer than the pin ${owner.label} and changes options:\n  ${changed.join('\n  ')}`,
    );
    process.exitCode = 1;
  }
}

const FILE = join(import.meta.dirname, '../src/grammars.generated.ts');
const { values } = parseArgs({ options: { check: { type: 'boolean' } } });
const pinned = await grammarsOf(text);
const generated = await render(pinned);
if (values.check === true) {
  const committed = await readFile(FILE, 'utf8');
  if (committed !== generated) {
    console.error(
      `${FILE} differs from what the pinned sources give; run npx nx run shell:grammars`,
    );
    process.exitCode = 1;
  }
  await drift(pinned);
} else await writeFile(FILE, generated);
