import type { Word as SyntaxWord } from 'sh-syntax/sync';

// A word of a simple command as the wrapper table reads it: its value (null when the walk
// does not know it), and `written`, the value when known, else the word as written.
export interface Lexeme {
  readonly node: SyntaxWord;
  readonly value: string | null;
  readonly written: string;
}

const unquote = (word: string) => word.replace(/^(['"])(.*)\1$/s, '$2');

export const baseName = (path: string): string => path.split('/').at(-1)!;

// What stands between a wrapper's options and its command: the index of the command, and
// the folders the operands move it to (chroot's new root).
export interface Operands {
  readonly at: number;
  readonly folders: readonly (string | null)[];
}

// A word that runs the command after its own options, as its synopsis gives them:
// `flags` take no value, `values` take the rest of the cluster or the next word,
// `attached` take only the rest of the cluster (GNU xargs -i[R]), `long` are whole words
// that take no value or only `=value`, `longValues` take `=value` or the next word,
// `legacy` matches an old option form of its own (nice -5), and `operands` reads what
// stands between the options and the command. `alone` names the options after which the
// words are no command (sudo -e edits files, command -v names programs): the wrapper is
// then the program. `permute` reads options again after the operands, as GNU getopt does
// (flock FILE -c, su USER -c). `path` is true for a program, which a path such as
// /usr/bin/time also names. `folder` names the options whose value is the folder the
// command starts in (env -C, sudo -D, pnpm -C), and `split` env's -S, whose string env
// splits into words that it reads in its place. `call` names the options whose value is a
// script for sh (npx -c), and `shell` the flags that make the command's words a script
// for sh (pnpm exec -c). `then` names the subcommands of which one must follow the
// options, each with options of its own (pnpm exec, pnpm dlx); none for a plain wrapper.
export interface Wrapper {
  readonly flags: string;
  readonly values: string;
  readonly attached: string;
  readonly long: readonly string[];
  readonly longValues: readonly string[];
  readonly legacy: RegExp | null;
  readonly operands: (words: readonly Lexeme[], i: number) => Operands | null;
  readonly alone: readonly string[];
  readonly permute: boolean;
  readonly path: boolean;
  readonly folder: readonly string[];
  readonly split: readonly string[];
  readonly call: readonly string[];
  readonly shell: readonly string[];
  readonly then: ReadonlyMap<string, Wrapper>;
}

const noOperands = (_words: readonly Lexeme[], i: number): Operands => ({
  at: i,
  folders: [],
});
const assignments =
  (pattern: RegExp) =>
  (words: readonly Lexeme[], i: number): Operands => {
    let j = i;
    while (j < words.length && pattern.test(unquote(words[j]!.written))) j += 1;
    return { at: j, folders: [] };
  };
// One operand that must be there (flock's file, ssh's host).
const one = (words: readonly Lexeme[], i: number): Operands | null =>
  i < words.length ? { at: i + 1, folders: [] } : null;
// One operand that may be left out (su's user, script's file).
const optional = (words: readonly Lexeme[], i: number): Operands => ({
  at: Math.min(i + 1, words.length),
  folders: [],
});
const DURATION = /^(?:\d+(?:\.\d+)?[smhd]?|\$\{?[A-Za-z_]\w*\}?)$/;
const duration = (words: readonly Lexeme[], i: number): Operands | null =>
  i < words.length && DURATION.test(unquote(words[i]!.written))
    ? { at: i + 1, folders: [] }
    : null;
const plain = (path: boolean): Wrapper => ({
  flags: '',
  values: '',
  attached: '',
  long: [],
  longValues: [],
  legacy: null,
  operands: noOperands,
  alone: [],
  permute: false,
  path,
  folder: [],
  split: [],
  call: [],
  shell: [],
  then: new Map(),
});
// zsh's precommand modifiers run a builtin such as cd in this shell. `command -v` and
// `-V` name the programs after them.
const PRECOMMANDS: [string, Wrapper][] = [
  ['command', { ...plain(false), flags: 'pvV', alone: ['-v', '-V'] }],
  ['builtin', plain(false)],
  ['noglob', plain(false)],
  ['nocorrect', plain(false)],
];
// The words that keep a builtin in this shell, so a `cd` after them moves this shell.
export const SHELL_PRECOMMANDS: ReadonlyMap<string, Wrapper> = new Map([
  ...PRECOMMANDS,
  ['time', plain(false)],
]);
// The `time` keyword, and /usr/bin/time with its options (GNU time(1) and the macOS
// one). mvdan/sh leaves the options of the keyword in the words of the command it times:
// `time -o f git …`.
export const TIME: Wrapper = {
  ...plain(true),
  flags: 'alhpqv',
  values: 'of',
  long: ['--append', '--portability', '--quiet', '--verbose'],
  longValues: ['--output', '--format'],
};
// GNU and BSD timeout.
const timeout: Wrapper = {
  ...plain(true),
  flags: 'fpv',
  values: 'ks',
  long: ['--foreground', '--preserve-status', '--verbose'],
  longValues: ['--kill-after', '--signal'],
  operands: duration,
};
// pnpm's options before `exec` (pnpm.io/cli/exec, /filtering, /pnpm-cli), then exec's own.
const PNPM_EXEC: Wrapper = {
  ...plain(true),
  flags: 'rc',
  values: 'F',
  long: [
    '--recursive',
    '--parallel',
    '--no-reporter-hide-prefix',
    '--report-summary',
    '--shell-mode',
  ],
  longValues: ['--resume-from', '--filter'],
  shell: ['-c', '--shell-mode'],
};
// npm's config (npm-config(7)), as npm 12.2's @npmcli/config definitions give it: the keys
// that take no value (`--no-KEY` sets one false), the two that take no value or one of
// their own (`--color always`), the keys that take a value, after `=` or as the next word,
// and the shorthands, each of which npm reads as the words it stands for.
const NPM_SWITCHES = new Set([
  'all',
  'allow-same-version',
  'allow-scripts-pending',
  'allow-scripts-pin',
  'allow-unused-patches',
  'audit',
  'bin-links',
  'bypass-2fa',
  'commit-hooks',
  'dangerously-allow-all-scripts',
  'description',
  'dev',
  'diff-ignore-all-space',
  'diff-name-only',
  'diff-no-prefix',
  'diff-text',
  'dry-run',
  'engine-strict',
  'expect-results',
  'force',
  'foreground-scripts',
  'format-package-lock',
  'fund',
  'git-tag-version',
  'global',
  'global-style',
  'if-present',
  'ignore-existing',
  'ignore-extension',
  'ignore-patch-failures',
  'ignore-scripts',
  'include-attestations',
  'include-staged',
  'include-workspace-root',
  'init-private',
  'install-links',
  'json',
  'keep-edit-dir',
  'legacy-bundling',
  'legacy-peer-deps',
  'link',
  'long',
  'offline',
  'omit-lockfile-registry-resolved',
  'optional',
  'package-lock',
  'package-lock-only',
  'packages-all',
  'parseable',
  'prefer-dedupe',
  'prefer-offline',
  'prefer-online',
  'production',
  'progress',
  'provenance',
  'read-only',
  'rebuild-bundle',
  'save',
  'save-bundle',
  'save-dev',
  'save-exact',
  'save-optional',
  'save-peer',
  'save-prod',
  'sign-git-commit',
  'sign-git-tag',
  'strict-allow-scripts',
  'strict-npmrc',
  'strict-peer-deps',
  'strict-ssl',
  'timing',
  'unicode',
  'update-notifier',
  'usage',
  'version',
  'versions',
  'workspaces',
  'workspaces-update',
  'yes',
]);
const NPM_EITHER = new Set(['browser', 'color']);
const NPM_VALUES = new Set([
  '_auth',
  'access',
  'allow-directory',
  'allow-file',
  'allow-git',
  'allow-remote',
  'allow-scripts',
  'also',
  'audit-level',
  'auth-type',
  'before',
  'ca',
  'cache',
  'cache-max',
  'cache-min',
  'cafile',
  'call',
  'cert',
  'cidr',
  'cpu',
  'depth',
  'diff',
  'diff-dst-prefix',
  'diff-src-prefix',
  'diff-unified',
  'edit-dir',
  'editor',
  'expect-result-count',
  'expires',
  'extension-file',
  'fetch-retries',
  'fetch-retry-factor',
  'fetch-retry-maxtimeout',
  'fetch-retry-mintimeout',
  'fetch-timeout',
  'git',
  'global-ignore-file',
  'globalconfig',
  'heading',
  'https-proxy',
  'include',
  'init-author-email',
  'init-author-name',
  'init-author-url',
  'init-license',
  'init-module',
  'init-type',
  'init-version',
  'init.author.email',
  'init.author.name',
  'init.author.url',
  'init.license',
  'init.module',
  'init.version',
  'install-strategy',
  'key',
  'libc',
  'local-address',
  'location',
  'lockfile-version',
  'loglevel',
  'logs-dir',
  'logs-max',
  'maxsockets',
  'message',
  'min-release-age',
  'min-release-age-exclude',
  'name',
  'node-gyp',
  'node-options',
  'noproxy',
  'omit',
  'only',
  'orgs',
  'orgs-permission',
  'os',
  'otp',
  'pack-destination',
  'package',
  'packages',
  'packages-and-scopes-permission',
  'password',
  'patches-dir',
  'prefix',
  'preid',
  'provenance-file',
  'proxy',
  'registry',
  'replace-registry-host',
  'save-prefix',
  'sbom-format',
  'sbom-type',
  'scope',
  'scopes',
  'script-shell',
  'searchexclude',
  'searchlimit',
  'searchopts',
  'searchstaleness',
  'shell',
  'tag',
  'tag-version-prefix',
  'to',
  'token-description',
  'umask',
  'user-agent',
  'userconfig',
  'viewer',
  'which',
  'workspace',
]);
const NPM_SHORTHANDS: ReadonlyMap<string, readonly [string, string?]> = new Map<
  string,
  readonly [string, string?]
>([
  ['enjoy-by', ['--before']],
  ['d', ['--loglevel', 'info']],
  ['dd', ['--loglevel', 'verbose']],
  ['ddd', ['--loglevel', 'silly']],
  ['quiet', ['--loglevel', 'warn']],
  ['q', ['--loglevel', 'warn']],
  ['s', ['--loglevel', 'silent']],
  ['silent', ['--loglevel', 'silent']],
  ['verbose', ['--loglevel', 'verbose']],
  ['desc', ['--description']],
  ['help', ['--usage']],
  ['local', ['--no-global']],
  ['n', ['--no-yes']],
  ['no', ['--no-yes']],
  ['porcelain', ['--parseable']],
  ['readonly', ['--read-only']],
  ['reg', ['--registry']],
  ['iwr', ['--include-workspace-root']],
  ['ws', ['--workspaces']],
  ['a', ['--all']],
  ['c', ['--call']],
  ['f', ['--force']],
  ['g', ['--global']],
  ['L', ['--location']],
  ['l', ['--long']],
  ['m', ['--message']],
  ['p', ['--parseable']],
  ['C', ['--prefix']],
  ['S', ['--save']],
  ['B', ['--save-bundle']],
  ['D', ['--save-dev']],
  ['E', ['--save-exact']],
  ['O', ['--save-optional']],
  ['P', ['--save-prod']],
  ['?', ['--usage']],
  ['H', ['--usage']],
  ['h', ['--usage']],
  ['v', ['--version']],
  ['w', ['--workspace']],
  ['y', ['--yes']],
]);
// npx is `npm exec` after a pass of its own (npm's bin/npx-cli.js): -p is --package,
// --shell is --script-shell, --no-install is --no, and npx puts `--` in front of the first
// word that no option takes. npm reads its config with nopt, which reads an option
// anywhere before a `--`, so `npm exec tsc -c 'git push'` runs `git push`. `npm x` is
// `npm exec`.
export interface NpmRunner {
  readonly path: true;
  readonly runs: 'npx' | 'npm';
}
// pnpm dlx (pnpm.io/cli/dlx), and its short form pnpx.
const PNPM_DLX: Wrapper = {
  ...plain(true),
  flags: 'cs',
  long: ['--shell-mode', '--silent'],
  longValues: ['--package', '--allow-build'],
  shell: ['-c', '--shell-mode'],
};
// util-linux flock(1): flock [options] FILE COMMAND…, or flock [options] FILE -c COMMAND.
const FLOCK: Wrapper = {
  ...plain(true),
  flags: 'sxenoFu',
  values: 'wEc',
  long: [
    '--shared',
    '--exclusive',
    '--unlock',
    '--nb',
    '--nonblock',
    '--nonblocking',
    '--close',
    '--no-fork',
    '--fcntl',
    '--verbose',
  ],
  longValues: [
    '--timeout',
    '--wait',
    '--conflict-exit-code',
    '--start',
    '--length',
    '--command',
  ],
  operands: one,
  permute: true,
  call: ['-c', '--command'],
};
// script(1): util-linux `script [options] [FILE] -c COMMAND` and BSD
// `script [-aeFkqr] [FILE [COMMAND…]]`.
const SCRIPT: Wrapper = {
  ...plain(true),
  flags: 'aefqFkr',
  values: 'IOBTmEoc',
  attached: 't',
  long: ['--append', '--return', '--flush', '--force', '--quiet', '--timing'],
  longValues: [
    '--log-in',
    '--log-out',
    '--log-io',
    '--log-timing',
    '--logging-format',
    '--echo',
    '--output-limit',
    '--command',
  ],
  operands: optional,
  permute: true,
  call: ['-c', '--command'],
};
// xargs runs its command with more operands from stdin, so it is no wrapper: see the walk.
export const WRAPPERS: ReadonlyMap<string, Wrapper | NpmRunner> = new Map<
  string,
  Wrapper | NpmRunner
>([
  ...PRECOMMANDS,
  ['exec', { ...plain(false), flags: 'cl', values: 'a' }],
  ['time', TIME],
  ['timeout', timeout],
  ['gtimeout', timeout],
  // GNU nice(1): -n N, --adjustment=N, and the legacy -N and --N.
  [
    'nice',
    {
      ...plain(true),
      values: 'n',
      longValues: ['--adjustment'],
      legacy: /^--?\d+$/,
    },
  ],
  // GNU env(1) and the BSD one.
  [
    'env',
    {
      ...plain(true),
      flags: 'iv0',
      values: 'uCPSa',
      long: [
        '-',
        '--ignore-environment',
        '--null',
        '--debug',
        '--block-signal',
        '--default-signal',
        '--ignore-signal',
        '--list-signal-handling',
      ],
      longValues: ['--unset', '--chdir', '--split-string', '--argv0'],
      operands: assignments(/^[^=]+=/),
      folder: ['-C', '--chdir'],
      split: ['-S', '--split-string'],
    },
  ],
  ['caffeinate', { ...plain(true), flags: 'dimsu', values: 'tw' }],
  ['nohup', plain(true)],
  // sudo(8): -e edits files, -l lists, -v, -V and -K run no command.
  [
    'sudo',
    {
      ...plain(true),
      flags: 'AbBEeHiKklnNPSsVv',
      values: 'CDghpRrTtUu',
      long: [
        '--askpass',
        '--background',
        '--bell',
        '--edit',
        '--list',
        '--login',
        '--no-update',
        '--non-interactive',
        '--preserve-env',
        '--preserve-groups',
        '--remove-timestamp',
        '--reset-timestamp',
        '--set-home',
        '--shell',
        '--stdin',
        '--validate',
        '--version',
      ],
      longValues: [
        '--chdir',
        '--chroot',
        '--close-from',
        '--command-timeout',
        '--group',
        '--host',
        '--other-user',
        '--prompt',
        '--role',
        '--type',
        '--user',
      ],
      alone: [
        '-e',
        '--edit',
        '-l',
        '--list',
        '-K',
        '--remove-timestamp',
        '-V',
        '--version',
        '-v',
        '--validate',
      ],
      operands: assignments(/^[A-Za-z_]\w*=/),
      folder: ['-D', '--chdir'],
    },
  ],
  // OpenBSD doas(1): -C checks a config, -L clears a login, -s runs a shell.
  [
    'doas',
    { ...plain(true), flags: 'Lns', values: 'Cu', alone: ['-C', '-L', '-s'] },
  ],
  // util-linux setsid(1).
  [
    'setsid',
    { ...plain(true), flags: 'cfw', long: ['--ctty', '--fork', '--wait'] },
  ],
  // GNU stdbuf(1).
  [
    'stdbuf',
    {
      ...plain(true),
      values: 'ioe',
      longValues: ['--input', '--output', '--error'],
    },
  ],
  ['flock', FLOCK],
  // util-linux ionice(1): -p, -P and -u act on running processes, not on a command.
  [
    'ionice',
    {
      ...plain(true),
      flags: 't',
      values: 'cnpPu',
      long: ['--ignore'],
      longValues: ['--class', '--classdata', '--pid', '--pgid', '--uid'],
      alone: ['-p', '-P', '-u', '--pid', '--pgid', '--uid'],
    },
  ],
  // GNU chroot(1): the command starts in the new root. --skip-chdir is not read.
  [
    'chroot',
    {
      ...plain(true),
      longValues: ['--groups', '--userspec'],
      operands: (words, i) =>
        i < words.length ? { at: i + 1, folders: [words[i]!.value] } : null,
    },
  ],
  ['script', SCRIPT],
  ['npx', { path: true, runs: 'npx' }],
  ['npm', { path: true, runs: 'npm' }],
  ['pnpx', PNPM_DLX],
  [
    'pnpm',
    {
      ...plain(true),
      flags: 'rw',
      values: 'CF',
      long: ['--recursive', '--workspace-root'],
      longValues: ['--dir', '--filter'],
      folder: ['-C', '--dir'],
      then: new Map([
        ['exec', PNPM_EXEC],
        ['dlx', PNPM_DLX],
      ]),
    },
  ],
  // bun.com/docs/pm/bunx.
  [
    'bunx',
    {
      ...plain(true),
      values: 'p',
      long: ['--bun', '--no-install', '--verbose', '--silent'],
      longValues: ['--package'],
    },
  ],
]);

// What a wrapper and its options leave: the index of the next word, with the folders its
// options name (null for one the walk does not know) and each valued option with its
// value; env's -S string with the words before it (`options`, as written) and the index
// after it; the script of a runner's -c option; for a runner in shell mode, the index of
// the words it joins into a script; or an option its synopsis does not have, after which
// the walk cannot tell an option's value from the command.
export type Unwrapped =
  | {
      readonly kind: 'next';
      readonly at: number;
      readonly folders: readonly (string | null)[];
      readonly options: readonly (readonly [string, string | null])[];
    }
  | {
      readonly kind: 'split';
      readonly options: readonly string[];
      readonly string: string | null;
      readonly at: number;
    }
  | {
      readonly kind: 'call';
      readonly script: string | null;
      readonly folders: readonly (string | null)[];
    }
  | {
      readonly kind: 'shell';
      readonly at: number;
      readonly folders: readonly (string | null)[];
    }
  | { readonly kind: 'unknown-option'; readonly option: string };

// The words after a wrapper's options from `from` on, or null when they do not fit its
// synopsis (no command follows, or an option says none does). `source` gives a word as
// written.
export function unwrap(
  wrapper: Wrapper | NpmRunner,
  words: readonly Lexeme[],
  from: number,
  source: (i: number) => string,
): Unwrapped | null {
  return 'runs' in wrapper
    ? npmOptions(wrapper.runs, words, from)
    : wrapperOptions(wrapper, words, from, source);
}

function wrapperOptions(
  wrapper: Wrapper,
  words: readonly Lexeme[],
  from: number,
  source: (i: number) => string,
): Unwrapped | null {
  const folders: (string | null)[] = [];
  const options: (readonly [string, string | null])[] = [];
  let shellMode = false;
  let alone = false;
  let j = from;
  // An option the synopsis does not have. Before a subcommand such as pnpm's `exec`, it
  // matters only when that subcommand follows.
  const unknown = (option: string): Unwrapped | null =>
    wrapper.then.size === 0 ||
    words.slice(j + 1).some(({ written }) => wrapper.then.has(unquote(written)))
      ? { kind: 'unknown-option', option }
      : null;
  for (; j < words.length; j += 1) {
    const word = unquote(words[j]!.written);
    if (word === '--') {
      j += 1;
      break;
    }
    if (wrapper.legacy?.test(word)) continue;
    const start = j;
    // The value of the option at `start`: the rest of its word after `cut` characters, or
    // the next word.
    const optionValue = (cut: number) =>
      cut < word.length
        ? (words[start]!.value?.slice(cut) ?? null)
        : (words[(j += 1)]?.value ?? null);
    let option: string;
    let value: string | null;
    let before = '';
    const name = word.split('=')[0]!;
    if (wrapper.long.includes(name)) {
      if (wrapper.shell.includes(word)) shellMode = true;
      if (wrapper.alone.includes(name)) alone = true;
      continue;
    }
    if (word.startsWith('--')) {
      option = name;
      if (!wrapper.longValues.includes(option)) return unknown(option);
      value = optionValue(word.includes('=') ? option.length + 1 : word.length);
    } else {
      if (!/^-./.test(word)) break;
      let k = 1;
      while (k < word.length && wrapper.flags.includes(word[k]!)) k += 1;
      const cluster = word.slice(1, k);
      if (
        wrapper.shell.some(
          (flag) => /^-.$/.test(flag) && cluster.includes(flag[1]!),
        )
      )
        shellMode = true;
      if (
        wrapper.alone.some(
          (flag) => /^-.$/.test(flag) && cluster.includes(flag[1]!),
        )
      )
        alone = true;
      if (k === word.length) continue;
      if (wrapper.attached.includes(word[k]!)) continue;
      if (!wrapper.values.includes(word[k]!)) return unknown(`-${word[k]}`);
      option = `-${word[k]}`;
      before = cluster;
      value = optionValue(k + 1);
    }
    if (wrapper.alone.includes(option)) alone = true;
    options.push([option, value]);
    if (wrapper.split.includes(option))
      return {
        kind: 'split',
        options: [
          ...Array.from({ length: start - from }, (_, i) => source(from + i)),
          ...(before ? [`-${before}`] : []),
        ],
        string: value,
        at: j + 1,
      };
    if (wrapper.call.includes(option))
      return { kind: 'call', script: value, folders };
    if (wrapper.folder.includes(option)) folders.push(value);
  }
  if (alone) return null;
  if (wrapper.then.size > 0) {
    const then =
      words[j] === undefined
        ? undefined
        : wrapper.then.get(unquote(words[j]!.written));
    if (then === undefined) return null;
    const after = unwrap(then, words, j + 1, source);
    if (
      after === null ||
      after.kind === 'split' ||
      after.kind === 'unknown-option'
    )
      return after;
    return after.kind === 'next'
      ? {
          ...after,
          folders: [...folders, ...after.folders],
          options: [...options, ...after.options],
        }
      : { ...after, folders: [...folders, ...after.folders] };
  }
  const operands = wrapper.operands(words, j);
  if (operands === null) return null;
  folders.push(...operands.folders);
  if (wrapper.permute && operands.at > j) {
    const after = unwrap(
      { ...wrapper, operands: noOperands, permute: false },
      words,
      operands.at,
      source,
    );
    if (after?.kind !== 'next') return after;
    return {
      ...after,
      folders: [...folders, ...after.folders],
      options: [...options, ...after.options],
    };
  }
  return shellMode
    ? { kind: 'shell', at: operands.at, folders }
    : { kind: 'next', at: operands.at, folders, options };
}

// npm's options from `from` on (npm-config(7)), as npx reads them (`runs` is npx) or as npm
// does before its subcommand, which must be `exec` or `x`. Null when no command follows,
// or when npm runs another subcommand.
function npmOptions(
  runs: NpmRunner['runs'] | 'exec',
  words: readonly Lexeme[],
  from: number,
): Unwrapped | null {
  const options: (readonly [string, string | null])[] = [];
  // Whether nopt may read a later word as npm's own option: once npx takes a word that
  // nopt does not (`--no-yes tsc`), it puts no `--` in front of the command.
  let loose = runs !== 'npx';
  const unknown = (option: string, j: number): Unwrapped | null =>
    runs !== 'npm' ||
    words.slice(j + 1).some(({ written }) => NPM_EXEC.has(unquote(written)))
      ? { kind: 'unknown-option', option }
      : null;
  for (let j = from; j < words.length; j += 1) {
    const word = unquote(words[j]!.written);
    if (word === '--') return npmCommand(runs, words, j + 1, options, false);
    if (!/^-./.test(word)) return npmCommand(runs, words, j, options, loose);
    const equals = word.indexOf('=');
    const value = words[j]!.value;
    let key = word.slice(
      word.startsWith('--') ? 2 : 1,
      equals === -1 ? undefined : equals,
    );
    let attached: string | null | undefined =
      equals === -1 ? undefined : (value?.slice(equals + 1) ?? null);
    if (runs === 'npx' && key === 'p') key = 'package';
    else if (runs === 'npx' && key === 'shell') key = 'script-shell';
    else if (runs === 'npx' && key === 'no-install') {
      options.push(['--no-install', null]);
      continue;
    } else {
      const shorthand = NPM_SHORTHANDS.get(key);
      if (shorthand !== undefined) {
        const [long, given] = shorthand;
        if (given !== undefined) {
          if (attached !== undefined) return unknown(word, j);
          options.push([long, given]);
          continue;
        }
        key = long.slice(2);
      } else if (!word.startsWith('--')) return unknown(word, j);
    }
    const switches = (name: string) =>
      NPM_SWITCHES.has(name) || NPM_EITHER.has(name);
    const negated = key.startsWith('no-') && switches(key.slice(3));
    if (!switches(key) && !negated && !NPM_VALUES.has(key))
      return unknown(`--${key}`, j);
    if (attached === undefined && NPM_VALUES.has(key)) {
      const next = words[j + 1];
      if (next === undefined) return null;
      if (/^-/.test(unquote(next.written))) return unknown(`--${key}`, j);
      attached = next.value;
      j += 1;
    } else if (attached === undefined) {
      const next =
        words[j + 1] === undefined ? '' : unquote(words[j + 1]!.written);
      // nopt takes `true`, `false` or `null` after a key that takes no value, and a value
      // of its own after --color or --browser. npx puts `--` after the key, but npx takes
      // the word after `--no-KEY` as its value while nopt takes none.
      if (runs !== 'npx' && /^(?:true|false|null)$/.test(next))
        return unknown(`--${key}`, j);
      if (
        runs !== 'npx' &&
        NPM_EITHER.has(key) &&
        !/^-/.test(next) &&
        next !== ''
      )
        return unknown(`--${key}`, j);
      if (runs === 'npx' && negated) loose = true;
    }
    if (key === 'call')
      return { kind: 'call', script: attached ?? null, folders: [] };
    options.push([`--${key}`, attached ?? null]);
  }
  return null;
}
// npm exec's aliases (npm's lib/commands/exec.js).
const NPM_EXEC = new Set(['exec', 'x']);

// The command at `at`, or for npm the options of `exec` or `x` there. When nopt may read a
// later word as an option of npm, a word that starts with `-` after the command and before
// a `--` leaves the command unknown.
function npmCommand(
  runs: NpmRunner['runs'] | 'exec',
  words: readonly Lexeme[],
  at: number,
  options: readonly (readonly [string, string | null])[],
  loose: boolean,
): Unwrapped | null {
  if (runs === 'npm') {
    if (words[at] === undefined || !NPM_EXEC.has(unquote(words[at]!.written)))
      return null;
    const after = npmOptions('exec', words, at + 1);
    return after?.kind === 'next'
      ? { ...after, options: [...options, ...after.options] }
      : after;
  }
  if (at >= words.length) return null;
  const operands = words.slice(at + 1).map(({ written }) => unquote(written));
  const end = operands.indexOf('--');
  const option = operands
    .slice(0, end === -1 ? undefined : end)
    .find((word) => /^-/.test(word));
  if (loose && option !== undefined) return { kind: 'unknown-option', option };
  return { kind: 'next', at, folders: [], options };
}

// The programs that run a command given in their words, which the walk yields as a
// simple command of its own. xargs adds operands from stdin after the command's words.
// GNU xargs' -i, -l and -e take a value only in their own word, and --replace, --eof and
// --max-lines only after `=`.
export const XARGS: Wrapper = {
  ...plain(true),
  flags: '0oprtx',
  values: 'EIJLnPRSsad',
  attached: 'ile',
  long: [
    '--null',
    '--no-run-if-empty',
    '--verbose',
    '--interactive',
    '--exit',
    '--open-tty',
    '--replace',
    '--eof',
    '--max-lines',
  ],
  longValues: [
    '--arg-file',
    '--delimiter',
    '--max-args',
    '--max-procs',
    '--max-chars',
    '--process-slot-var',
  ],
};
// ssh's options from OpenSSH's synopsis, then the host: the words after it are the command
// the remote shell runs.
export const SSH: Wrapper = {
  ...plain(true),
  flags: '46AaCfGgKkMNnqsTtVvXxYy',
  values: 'BbcDEeFIiJLlmOoPpQRSWw',
  operands: one,
};
// util-linux su(1): su [options] [-] [USER [ARGUMENT…]], whose -c gives the user's shell
// a script. The arguments after the user go to that shell.
export const SU: Wrapper = {
  ...plain(true),
  flags: 'flmpP',
  values: 'cgGsw',
  long: ['-', '--login', '--preserve-environment', '--pty'],
  longValues: [
    '--command',
    '--session-command',
    '--group',
    '--supp-group',
    '--shell',
    '--whitelist-environment',
  ],
  operands: optional,
  permute: true,
  call: ['-c', '--command', '--session-command'],
};
// watch's options (procps-ng and the BSD port), then the command it runs through sh -c.
export const WATCH: Wrapper = {
  ...plain(true),
  flags: 'bcdeghprtwxC',
  values: 'nq',
  long: [
    '--beep',
    '--color',
    '--no-color',
    '--differences',
    '--errexit',
    '--chgexit',
    '--no-title',
    '--exec',
    '--precise',
    '--no-wrap',
    '--no-rerun',
  ],
  longValues: ['--interval', '--equexit'],
};
// The find actions that run a command up to `;` or `+`; -execdir and -okdir run it in the
// folder of each file.
export const FIND_RUNS: ReadonlyMap<string, 'here' | 'file'> = new Map([
  ['-exec', 'here'],
  ['-ok', 'here'],
  ['-execdir', 'file'],
  ['-okdir', 'file'],
]);
// The options of a docker command: the long ones that take no value and those that take
// one, after `=` or as the next word, and the letters of the short ones of each kind.
interface DockerOptions {
  readonly flags: ReadonlySet<string>;
  readonly values: ReadonlySet<string>;
  readonly shortFlags: string;
  readonly shortValues: string;
}
// The options of `docker run` and `docker exec` (`docker run --help`, Docker 28).
const DOCKER_FLAGS = new Set([
  '--detach',
  '--disable-content-trust',
  '--help',
  '--init',
  '--interactive',
  '--no-healthcheck',
  '--oom-kill-disable',
  '--privileged',
  '--publish-all',
  '--quiet',
  '--read-only',
  '--rm',
  '--sig-proxy',
  '--tty',
  '--use-api-socket',
]);
const DOCKER_VALUES = new Set([
  '--add-host',
  '--annotation',
  '--attach',
  '--blkio-weight',
  '--blkio-weight-device',
  '--cap-add',
  '--cap-drop',
  '--cgroup-parent',
  '--cgroupns',
  '--cidfile',
  '--cpu-period',
  '--cpu-quota',
  '--cpu-rt-period',
  '--cpu-rt-runtime',
  '--cpu-shares',
  '--cpus',
  '--cpuset-cpus',
  '--cpuset-mems',
  '--detach-keys',
  '--device',
  '--device-cgroup-rule',
  '--device-read-bps',
  '--device-read-iops',
  '--device-write-bps',
  '--device-write-iops',
  '--dns',
  '--dns-option',
  '--dns-search',
  '--domainname',
  '--entrypoint',
  '--env',
  '--env-file',
  '--expose',
  '--gpus',
  '--group-add',
  '--health-cmd',
  '--health-interval',
  '--health-retries',
  '--health-start-interval',
  '--health-start-period',
  '--health-timeout',
  '--hostname',
  '--ip',
  '--ip6',
  '--ipc',
  '--isolation',
  '--label',
  '--label-file',
  '--link',
  '--link-local-ip',
  '--log-driver',
  '--log-opt',
  '--mac-address',
  '--memory',
  '--memory-reservation',
  '--memory-swap',
  '--memory-swappiness',
  '--mount',
  '--name',
  '--network',
  '--network-alias',
  '--oom-score-adj',
  '--pid',
  '--pids-limit',
  '--platform',
  '--publish',
  '--pull',
  '--restart',
  '--runtime',
  '--security-opt',
  '--shm-size',
  '--stop-signal',
  '--stop-timeout',
  '--storage-opt',
  '--sysctl',
  '--tmpfs',
  '--ulimit',
  '--umask',
  '--user',
  '--userns',
  '--uts',
  '--volume',
  '--volume-driver',
  '--volumes-from',
  '--workdir',
]);
// -d, -i, -t, -P and -q take no value; -a, -c, -e, -h, -l, -m, -p, -u, -v and -w take one.
const DOCKER_RUN: DockerOptions = {
  flags: DOCKER_FLAGS,
  values: DOCKER_VALUES,
  shortFlags: 'ditPq',
  shortValues: 'acehlmpuvw',
};
// `docker compose`'s own options before its subcommand (`docker compose --help`, Compose
// 5.6), with the hidden --verbose and -v.
const COMPOSE: DockerOptions = {
  flags: new Set([
    '--all-resources',
    '--compatibility',
    '--dry-run',
    '--help',
    '--verbose',
    '--version',
  ]),
  values: new Set([
    '--ansi',
    '--env-file',
    '--file',
    '--parallel',
    '--profile',
    '--progress',
    '--project-directory',
    '--project-name',
  ]),
  shortFlags: 'v',
  shortValues: 'fp',
};
// The options of `docker compose exec` and `docker compose run` (their --help, Compose
// 5.6), with exec's hidden -i and -t; -T is also spelled --no-TTY.
const COMPOSE_COMMANDS = new Map<string, DockerOptions>([
  [
    'exec',
    {
      flags: new Set([
        '--detach',
        '--dry-run',
        '--help',
        '--interactive',
        '--no-TTY',
        '--no-tty',
        '--privileged',
        '--tty',
      ]),
      values: new Set(['--env', '--index', '--user', '--workdir']),
      shortFlags: 'ditT',
      shortValues: 'euw',
    },
  ],
  [
    'run',
    {
      flags: new Set([
        '--build',
        '--detach',
        '--dry-run',
        '--help',
        '--interactive',
        '--no-TTY',
        '--no-deps',
        '--no-tty',
        '--quiet',
        '--quiet-build',
        '--quiet-pull',
        '--remove-orphans',
        '--rm',
        '--service-ports',
        '--tty',
        '--use-aliases',
      ]),
      values: new Set([
        '--cap-add',
        '--cap-drop',
        '--entrypoint',
        '--env',
        '--env-from-file',
        '--label',
        '--name',
        '--publish',
        '--pull',
        '--user',
        '--volume',
        '--workdir',
      ]),
      shortFlags: 'diqtPT',
      shortValues: 'elpuvw',
    },
  ],
]);
// docker's own options before the subcommand.
const DOCKER_GLOBAL_FLAGS = new Set(['-D', '--debug', '--tls', '--tlsverify']);
const DOCKER_GLOBAL_VALUES = new Set([
  '--config',
  '-c',
  '--context',
  '-H',
  '--host',
  '-l',
  '--log-level',
  '--tlscacert',
  '--tlscert',
  '--tlskey',
]);

type DockerOptionsEnd =
  | { readonly kind: 'at'; readonly at: number }
  | { readonly kind: 'unknown-option'; readonly option: string };

// The index of the first word from `i` that is no option of `options` (past a `--`).
function pastOptions(
  words: readonly string[],
  i: number,
  options: DockerOptions,
): DockerOptionsEnd {
  for (; i < words.length; i += 1) {
    const word = words[i]!;
    if (word === '--') return { kind: 'at', at: i + 1 };
    if (!word.startsWith('-')) break;
    if (word.startsWith('--')) {
      const option = word.split('=')[0]!;
      if (options.flags.has(option)) continue;
      if (!options.values.has(option))
        return { kind: 'unknown-option', option };
      if (!word.includes('=')) i += 1;
      continue;
    }
    // A cluster such as -it, or one that ends in an option with a value: -itu root.
    let k = 1;
    while (k < word.length && options.shortFlags.includes(word[k]!)) k += 1;
    if (k === word.length) continue;
    if (!options.shortValues.includes(word[k]!))
      return { kind: 'unknown-option', option: `-${word[k]}` };
    if (k === word.length - 1) i += 1;
  }
  return { kind: 'at', at: i };
}

// Where the command of `docker [container] run|exec … <image|container> <command>`, or of
// `docker compose exec|run … <service> <command>` (also `docker-compose`), starts; an
// option docker's synopsis does not have, after which the walk cannot tell the image from
// a value; or null when the words are no such call.
export function dockerCommand(
  words: readonly string[],
):
  | { readonly kind: 'command'; readonly at: number }
  | { readonly kind: 'unknown-option'; readonly option: string }
  | null {
  const compose = baseName(words[0] ?? '') === 'docker-compose';
  let i = 1;
  if (!compose)
    for (; i < words.length && words[i]!.startsWith('-'); i += 1) {
      const word = words[i]!;
      if (word.includes('=') || DOCKER_GLOBAL_FLAGS.has(word)) continue;
      if (!DOCKER_GLOBAL_VALUES.has(word))
        return { kind: 'unknown-option', option: word };
      i += 1;
    }
  let options: DockerOptions | undefined = DOCKER_RUN;
  if (compose || words[i] === 'compose') {
    const end = pastOptions(words, compose ? i : i + 1, COMPOSE);
    if (end.kind === 'unknown-option') return end;
    i = end.at;
    options = COMPOSE_COMMANDS.get(words[i] ?? '');
  } else {
    if (words[i] === 'container') i += 1;
    if (words[i] !== 'run' && words[i] !== 'exec') options = undefined;
  }
  if (options === undefined) return null;
  const end = pastOptions(words, i + 1, options);
  if (end.kind === 'unknown-option') return end;
  return end.at + 1 < words.length ? { kind: 'command', at: end.at + 1 } : null;
}
