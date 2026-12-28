import type { Word as SyntaxWord } from 'sh-syntax/sync';

import {
  type Grammar,
  type Option,
  type OptionName,
  type Read,
  type Token,
  mayBeOption,
  readOptions,
  unquote,
} from './getopt.ts';
import {
  CAFFEINATE,
  CHROOT,
  DOAS,
  ENV,
  FLOCK,
  IONICE,
  NICE,
  NOHUP,
  SCRIPT,
  SETSID,
  SSH as SSH_GRAMMAR,
  STDBUF,
  SUDO,
  SU as SU_GRAMMAR,
  TIMEOUT,
  TIME as TIME_GRAMMAR,
  WATCH as WATCH_GRAMMAR,
  XARGS as XARGS_GRAMMAR,
} from './grammars.generated.ts';
import { type NpmParser, UNKNOWN, npmExec } from './npm-exec.ts';
import { nth } from './nth.ts';
import { holdsPattern } from './words.ts';

// A word of a simple command as the wrapper table reads it: its value (null when the walk
// does not know it), and `written`, the value when known, else the word as written.
// `fields` are the fields it makes, as argumentFields gives them. The walk reads a word
// here and not from its node again: a program such as find may start its command with other
// words than its own.
export interface Lexeme extends Token {
  readonly node: SyntaxWord;
  readonly fields: readonly (string | null)[] | null;
}

// Whether the words after a word may stand elsewhere than they are written, or the word be
// another than its value, since the shell may make none or several words of it. An unquoted
// expansion with no value is removed, and "only brace expansion, word splitting, and
// pathname expansion can increase the number of words", with `"$@"` and `"${name[@]}"`
// (bash(1) EXPANSION, Word Splitting).
export const mayShift = ({ node, value, fields }: Lexeme): boolean =>
  holdsPattern(node) ||
  fields?.length !== 1 ||
  (value !== null && fields[0] !== value);

// How often the walk reads the words a wrapper reads: `again` where splitCommand (walk.ts)
// puts the fields of a word whose value the walk knows in its place and the command is read
// from the start, or `once`, where nothing does.
type Reading = 'again' | 'once';

export const baseName = (path: string): string =>
  path.slice(path.lastIndexOf('/') + 1);

// What an option of a wrapper does besides its grammar: its value is the folder the
// command starts in (env -C, sudo -D, pnpm -C), a string env splits into words that it
// reads in its place (env -S), or a script for sh (flock FILE -c, su -c); it makes the
// command's words a script for sh (pnpm exec -c); it says no command follows, so the
// wrapper is the program (sudo -e, command -v, --help), or does so when it has no value
// (sudo -h, whose value names a host); it empties the command's environment, unsets a
// variable of it, or sets variables from a file the walk does not read (env -i, env -u,
// env --env0-from); it starts the command in a folder the walk does not know, whatever
// other options say (sudo -i and su -l in the user's home, sudo -R in another root, pnpm
// -r in each package); it keeps the caller's folder where an operand would move it
// (chroot --skip-chdir); or it sets the variables it names to values the walk does not
// know (stdbuf -o, which preloads a library). env's `-` empties the environment and ends the
// options to one of its owners only.
type Meaning =
  | 'folder'
  | 'split'
  | 'call'
  | 'shell'
  | 'alone'
  | 'alone-without-value'
  | 'clear-environment'
  | 'clear-environment-and-may-end'
  | 'unset'
  | 'read-environment'
  | 'preserve-environment'
  | 'unknown-folder'
  | 'stay'
  | { readonly sets: readonly string[] };

// Every option of a wrapper's grammar is classified, so an option a newer owner's source
// adds fails the typecheck until someone reads what it does: a meaning; `inert` when it
// changes nothing the walk yields (a log file, a signal, a priority); `walked` when the
// walk reads it where it reads the program (ssh -o and -F, watch -x); or `refused` when
// it changes what the walk yields in a way the walk does not model, so a line with it is
// an unknown option.
type Effect = Meaning | 'inert' | 'walked' | 'refused';

type Meanings<G extends Grammar> = { readonly [N in OptionName<G>]: Effect };

// What stands between a wrapper's options and its command: nothing; the words that set a
// variable of the command's environment, after the options (env) or among them (sudo,
// which reads its options again after each); timeout's duration;
// chroot's new root, where the command starts; one operand that must be there (ssh's
// host) or may be left out (su's user, script's file), after which `again` reads the
// options once more (su USER -c, script FILE -q); flock's file, after which `-c` or
// `--command` gives a script for sh; or `rest`, nothing too, where a word the walk does not
// know is no option to refuse (see unreadOption).
type Operands =
  | { readonly kind: 'none' }
  | { readonly kind: 'assignments'; readonly pattern: RegExp }
  | { readonly kind: 'assignments-among-options'; readonly pattern: RegExp }
  | { readonly kind: 'duration' }
  | { readonly kind: 'root' }
  | { readonly kind: 'one'; readonly again: boolean }
  | { readonly kind: 'optional'; readonly again: boolean }
  | { readonly kind: 'lock-file' }
  | { readonly kind: 'rest' };

// A word that runs the command after its own options and operands. `path` is true for a
// program, which a path such as /usr/bin/time also names. `legacy` matches an old option
// form that the program reads before getopt does (nice -5). `edits` are what it does to
// the environment before its options do, from what its options preserve of it: sudo and
// doas give the command the environment their policy decides.
export interface CommandWrapper {
  readonly kind: 'command';
  readonly grammar: Grammar;
  readonly meanings: Readonly<Partial<Record<string, Effect>>>;
  readonly operands: Operands;
  readonly path: boolean;
  readonly legacy?: RegExp;
  readonly edits: (preserved: Preserved) => readonly EnvironmentEdit[];
}

// What sudo's -E and --preserve-env options keep of the caller's environment: nothing
// they name, all of it (-E, a bare --preserve-env), the names a --preserve-env=LIST
// gives, or names the walk does not know (a LIST it does not know).
type Preserved =
  | { readonly kind: 'none' }
  | { readonly kind: 'all' }
  | { readonly kind: 'names'; readonly names: readonly string[] }
  | { readonly kind: 'unknown' };

const NOTHING_PRESERVED: Preserved = { kind: 'none' };

// What sudo keeps where two of its options preserve: all of it over a list, and a list the
// walk does not know over one it knows.
function joinPreserved(a: Preserved, b: Preserved): Preserved {
  if (a.kind === 'none') return b;
  if (b.kind === 'none') return a;
  if (a.kind === 'all' || b.kind === 'all') return { kind: 'all' };
  if (a.kind === 'unknown' || b.kind === 'unknown') return { kind: 'unknown' };
  return { kind: 'names', names: [...a.names, ...b.names] };
}

const NO_EDITS = (): readonly EnvironmentEdit[] => [];

// A package manager, whose options are followed by a command: one of its `builtins`, after
// which it is the program; one of its `subcommands`, each a wrapper of its own (pnpm exec,
// pnpm dlx); one of its `scripts` subcommands, whose options are followed by a name (yarn
// run); or any other name. A name runs the package.json script of that name, or else the
// program it names (pnpm's implicit exec, yarn's run), which the walk cannot tell apart
// without the package.json. `paths` says what a name with a slash does: pnpm runs the
// program at that path, and yarn 4 reads the words after it again in that folder. No option
// of the manager itself gives a script: unwrapSubcommand reads none.
interface SubcommandWrapper {
  readonly kind: 'subcommands';
  readonly grammar: Grammar;
  readonly meanings: Readonly<Partial<Record<string, Exclude<Effect, 'call'>>>>;
  readonly subcommands: ReadonlyMap<string, CommandWrapper>;
  readonly scripts: ReadonlyMap<string, CommandWrapper>;
  readonly builtins: ReadonlySet<string>;
  readonly paths: 'program' | 'folder';
}

// npx and `npm exec`, whose words npm-exec.ts reads with npm's own parser. npm reads an
// option anywhere before a `--`, so the words it passes the command can be fewer than the
// words after it, and it runs nothing for an option it does not know or for --call with a
// command (`npm exec tsc -c 'git push'` is a usage error).
export interface NpmRunner {
  readonly kind: 'npm';
  readonly runs: 'npx' | 'npm';
}

export type Wrapper = CommandWrapper | SubcommandWrapper | NpmRunner;

// Whether a path such as /usr/bin/env names the wrapper: true for a program, false for a
// builtin of the shell.
export const onPath = (wrapper: Wrapper): boolean =>
  wrapper.kind !== 'command' || wrapper.path;

const NONE: Operands = { kind: 'none' };
const REST: Operands = { kind: 'rest' };

function command<const G extends Grammar>(
  grammar: G,
  meanings: Meanings<G>,
  operands: Operands = NONE,
  more: {
    readonly path?: false;
    readonly legacy?: RegExp;
    readonly edits?: (preserved: Preserved) => readonly EnvironmentEdit[];
  } = {},
): CommandWrapper {
  return {
    kind: 'command',
    grammar,
    meanings,
    operands,
    path: more.path ?? true,
    ...(more.legacy === undefined ? {} : { legacy: more.legacy }),
    edits: more.edits ?? NO_EDITS,
  };
}

// --help and --version of a GNU program print and exit (GETOPT_HELP_OPTION_DECL).
const GNU = { '--help': 'alone', '--version': 'alone' } as const;
// util-linux spells them -h and -V.
const UTIL_LINUX = { '-h': 'alone', '-V': 'alone' } as const;
// The security policy of doas (keepenv, setenv in doas.conf, which the walk does not read)
// decides the command's environment.
const DOAS_POLICY = (): readonly EnvironmentEdit[] => [
  { kind: 'unknown', keep: [] },
];
// The variables sudo sets whatever its caller gives when -E keeps the rest (sudoers(5):
// set_logname, secure_path, set_home and always_set_home, SUDO_PS1 as PS1, and the SUDO_*
// variables; probed with sudo 1.9.17p2: `sudo -n -E env`).
const SUDO_SETS = [
  'HOME',
  'LOGNAME',
  'MAIL',
  'PATH',
  'PS1',
  'SHELL',
  'USER',
  'USERNAME',
  'SUDO_COMMAND',
  'SUDO_GID',
  'SUDO_HOME',
  'SUDO_UID',
  'SUDO_USER',
] as const;
// The variables of sudo's env_delete list but BASH_ENV and ENV, which -E does not keep
// (`sudo -V` as root, sudo 1.9.17p2 on Linux). The list varies by system and by sudoers,
// so each may be unset.
const SUDO_DELETES = [
  'BASHOPTS',
  'CDPATH',
  'FPATH',
  'GLOBIGNORE',
  'HOSTALIASES',
  'IFS',
  'JAVA_TOOL_OPTIONS',
  'LOCALDOMAIN',
  'NLSPATH',
  'NULLCMD',
  'PATH_LOCALE',
  'PERL5DB',
  'PERL5LIB',
  'PERL5OPT',
  'PERLIO_DEBUG',
  'PERLLIB',
  'PS4',
  'PYTHONHOME',
  'PYTHONINSPECT',
  'PYTHONPATH',
  'PYTHONUSERBASE',
  'READNULLCMD',
  'RES_OPTIONS',
  'RUBYLIB',
  'RUBYOPT',
  'SHELLOPTS',
  'TERMCAP',
  'TERMINFO',
  'TERMINFO_DIRS',
  'TERMPATH',
  'TMPPREFIX',
  'ZDOTDIR',
] as const;
// sudo's policy (sudoers(5), Command environment). By default env_reset runs the command
// in a new environment of the variables sudoers sets and those env_keep keeps, which the
// walk does not read; it drops every exported function (a value that starts with `()`)
// and keeps neither BASH_ENV nor ENV unless a --preserve-env list names them. -E (and a
// bare --preserve-env) keeps the caller's environment but the variables sudo sets and
// those env_delete drops, BASH_ENV, ENV and exported functions among them, and env_file
// and PAM may add any other. Probed with sudo 1.9.17p2: `sudo -n env`, `-E`,
// `--preserve-env`, `--preserve-env=BASH_ENV`.
function sudoPolicy(preserved: Preserved): readonly EnvironmentEdit[] {
  if (preserved.kind === 'all')
    return [
      { kind: 'vary', names: SUDO_SETS },
      { kind: 'may-set' },
      { kind: 'unset-functions' },
      { kind: 'unset', name: 'BASH_ENV' },
      { kind: 'unset', name: 'ENV' },
      { kind: 'may-unset', names: SUDO_DELETES },
    ];
  const keep = preserved.kind === 'names' ? preserved.names : [];
  return [
    { kind: 'unknown', keep },
    { kind: 'unset-functions' },
    ...(preserved.kind === 'unknown'
      ? []
      : ['BASH_ENV', 'ENV']
          .filter((name) => !keep.includes(name))
          .map((name): EnvironmentEdit => ({ kind: 'unset', name }))),
  ];
}
// The variables that preload a library: LD_PRELOAD, and dyld's on macOS.
const PRELOAD = [
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_FORCE_FLAT_NAMESPACE',
] as const;

// The grammars below are written by hand: each is a builtin of the shell or a program
// whose options are not a getopt optstring and `struct option` array in C (pnpm and its
// runners in TypeScript, bun in Zig, docker in Go's pflag), so the generator has nothing
// to read. A builtin's grammar is bash's internal_getopt string and zsh's precommand
// modifier, which take no long options.
const EMPTY = { short: '', long: [], permute: false } as const;

// zsh's precommand modifiers run a builtin such as cd in this shell. `command -v` and
// `-V` name the programs after them.
const PRECOMMANDS: [string, Wrapper][] = [
  [
    'command',
    command(
      { short: 'pvV', long: [], permute: false },
      { '-p': 'inert', '-v': 'alone', '-V': 'alone' },
      NONE,
      { path: false },
    ),
  ],
  ['builtin', command(EMPTY, {}, NONE, { path: false })],
  ['noglob', command(EMPTY, {}, NONE, { path: false })],
  ['nocorrect', command(EMPTY, {}, NONE, { path: false })],
];
// The words that keep a builtin in this shell, so a `cd` after them moves this shell.
export const SHELL_PRECOMMANDS: ReadonlyMap<string, Wrapper> = new Map([
  ...PRECOMMANDS,
  ['time', command(EMPTY, {}, NONE, { path: false })],
]);
// /usr/bin/time with its options (GNU time and the macOS one).
const TIME = command(TIME_GRAMMAR, {
  ...GNU,
  '-V': 'alone',
  '-a': 'inert',
  '-f': 'inert',
  '-o': 'inert',
  '-p': 'inert',
  '-q': 'inert',
  '-v': 'inert',
  '-h': 'inert',
  '-l': 'inert',
});
// The `time` keyword, whose options mvdan/sh leaves in the words of the command it times:
// `time -o f git …`. The shell reads them before it expands a word, so no expansion is one
// (probed in bash 5.3.9: `x=-p; time "$x" git push` runs a program `-p`).
export const TIME_KEYWORD: CommandWrapper = { ...TIME, operands: REST };
const timeout = command(
  TIMEOUT,
  {
    ...GNU,
    '-f': 'inert',
    '-k': 'inert',
    '-p': 'inert',
    '-q': 'inert',
    '-s': 'inert',
    '-v': 'inert',
  },
  { kind: 'duration' },
);
// pnpm exec (pnpm.io/cli/exec, /filtering, /pnpm-cli). -y, --env-file and --registry are
// global options, which pnpm takes after exec too, up to the command (pnpm 12.29.0
// crates/cli/src/cli_args/cli_command.rs, `global = true`; env_file.rs).
const PNPM_EXEC = command(
  {
    short: 'rcF:y',
    long: [
      { name: 'yes', arg: 'none', alias: 'y' },
      { name: 'env-file', arg: 'required' },
      { name: 'registry', arg: 'required' },
      { name: 'recursive', arg: 'none', alias: 'r' },
      { name: 'parallel', arg: 'none' },
      { name: 'no-reporter-hide-prefix', arg: 'none' },
      { name: 'report-summary', arg: 'none' },
      { name: 'shell-mode', arg: 'none', alias: 'c' },
      { name: 'resume-from', arg: 'required' },
      { name: 'filter', arg: 'required', alias: 'F' },
    ],
    permute: false,
  },
  // -r and --filter run the command in the folder of each package they select.
  {
    '-c': 'shell',
    '-r': 'unknown-folder',
    '-F': 'unknown-folder',
    '-y': 'inert',
    '--env-file': 'read-environment',
    '--registry': 'inert',
    '--parallel': 'inert',
    '--no-reporter-hide-prefix': 'inert',
    '--report-summary': 'inert',
    '--resume-from': 'inert',
  },
);
// pnpm dlx (pnpm.io/cli/dlx), and its short form pnpx.
const PNPM_DLX = command(
  {
    short: 'cs',
    long: [
      { name: 'shell-mode', arg: 'none', alias: 'c' },
      { name: 'silent', arg: 'none', alias: 's' },
      { name: 'package', arg: 'required' },
      { name: 'allow-build', arg: 'required' },
    ],
    permute: false,
  },
  {
    '-c': 'shell',
    '-s': 'inert',
    '--package': 'inert',
    '--allow-build': 'inert',
  },
);
// pnpm 12's own commands with their aliases (`pnpm help --all`, 12.29.0), each probed with
// `pnpm NAME --help` in a project with no scripts: test and stop run only a script, and
// start runs a script or server.js. A script of the name runs in place of some of them
// (clean, deploy, rebuild, setup), as `pnpm run` runs one. exec and dlx are subcommands.
const PNPM_BUILTINS: ReadonlySet<string> = new Set([
  'access',
  'add',
  'adduser',
  'approve',
  'approve-builds',
  'audit',
  'bin',
  'bugs',
  'c',
  'cache',
  'cat-file',
  'cat-index',
  'catalog',
  'change',
  'ci',
  'clean',
  'clean-install',
  'completion',
  'completion-server',
  'config',
  'create',
  'dedupe',
  'deploy',
  'deprecate',
  'dislink',
  'dist-tag',
  'dist-tags',
  'docs',
  'doctor',
  'edit',
  'env',
  'fetch',
  'find',
  'find-hash',
  'fund',
  'get',
  'help',
  'home',
  'i',
  'ic',
  'ignored-builds',
  'import',
  'info',
  'init',
  'install',
  'install-clean',
  'install-test',
  'issues',
  'it',
  'la',
  'lane',
  'licences',
  'licenses',
  'link',
  'list',
  'll',
  'ln',
  'login',
  'logout',
  'ls',
  'm',
  'multi',
  'outdated',
  'owner',
  'owners',
  'pack',
  'pack-app',
  'patch',
  'patch-commit',
  'patch-remove',
  'peers',
  'permissions',
  'ping',
  'pipeline',
  'pkg',
  'prefix',
  'profile',
  'prune',
  'publish',
  'purge',
  'rb',
  'rebuild',
  'recursive',
  'remove',
  'repo',
  'restart',
  'rm',
  'root',
  'rt',
  'run',
  'run-script',
  'runtime',
  's',
  'sbom',
  'se',
  'search',
  'self-update',
  'set',
  'set-script',
  'setup',
  'shim',
  'show',
  'ss',
  'stage',
  'star',
  'stars',
  'start',
  'stop',
  'store',
  't',
  'tasks',
  'team',
  'test',
  'token',
  'tst',
  'un',
  'undeprecate',
  'uni',
  'uninstall',
  'unlink',
  'unpublish',
  'unstar',
  'up',
  'update',
  'upgrade',
  'v',
  'version',
  'view',
  'whoami',
  'why',
  'with',
]);
// pnpm (and pn, the second name pnpm 12 installs for itself) with its options before its
// command (`pnpm help --all`, 12.29.0): -r, -w, --filter and --filter-prod run the command
// in the folder of each package they select, and --env-file sets variables from a file the
// walk does not read. Any other name runs a script of that name, or else the program
// (pnpm.io/cli/exec: "The exec part is actually optional when the command is not in
// conflict with a builtin pnpm command"; pnpm.io/cli/run; pnpm 11's run handler falls
// back to exec when no script has the name; pnpm 12 probed with a script and a bin).
const PNPM: SubcommandWrapper = {
  kind: 'subcommands',
  grammar: {
    short: 'rwC:F:svhy',
    long: [
      { name: 'recursive', arg: 'none', alias: 'r' },
      { name: 'workspace-root', arg: 'none', alias: 'w' },
      { name: 'dir', arg: 'required', alias: 'C' },
      { name: 'filter', arg: 'required', alias: 'F' },
      { name: 'filter-prod', arg: 'required' },
      { name: 'silent', arg: 'none', alias: 's' },
      { name: 'version', arg: 'none', alias: 'v' },
      { name: 'help', arg: 'none', alias: 'h' },
      { name: 'yes', arg: 'none', alias: 'y' },
      { name: 'env-file', arg: 'required' },
      { name: 'store-dir', arg: 'required' },
      { name: 'state-dir', arg: 'required' },
      { name: 'npmrc-auth-file', arg: 'required' },
      { name: 'workspace-packages', arg: 'required' },
      { name: 'registry', arg: 'required' },
      { name: 'https-proxy', arg: 'required' },
      { name: 'http-proxy', arg: 'required' },
      { name: 'no-proxy', arg: 'required' },
      { name: 'color', arg: 'optional' },
      { name: 'reporter', arg: 'required' },
      { name: 'loglevel', arg: 'required' },
      { name: 'test-pattern', arg: 'required' },
      { name: 'changed-files-ignore-pattern', arg: 'required' },
      { name: 'workspace-concurrency', arg: 'required' },
      { name: 'ignore-workspace', arg: 'none' },
      { name: 'no-progress', arg: 'none' },
      { name: 'stream', arg: 'none' },
      { name: 'aggregate-output', arg: 'none' },
      { name: 'use-stderr', arg: 'none' },
      { name: 'fail-if-no-match', arg: 'none' },
      { name: 'no-fail-if-no-match', arg: 'none' },
      { name: 'include-workspace-root', arg: 'none' },
      { name: 'no-include-workspace-root', arg: 'none' },
      { name: 'sort', arg: 'none' },
      { name: 'no-sort', arg: 'none' },
      { name: 'reverse', arg: 'none' },
      { name: 'parallel', arg: 'none' },
    ],
    permute: false,
  },
  meanings: {
    '-C': 'folder',
    '-r': 'unknown-folder',
    '-w': 'unknown-folder',
    '-F': 'unknown-folder',
    '--filter-prod': 'unknown-folder',
    '--env-file': 'read-environment',
    '-v': 'alone',
    '-h': 'alone',
    '-s': 'inert',
    '-y': 'inert',
    '--store-dir': 'inert',
    '--state-dir': 'inert',
    '--npmrc-auth-file': 'inert',
    '--workspace-packages': 'inert',
    '--registry': 'inert',
    '--https-proxy': 'inert',
    '--http-proxy': 'inert',
    '--no-proxy': 'inert',
    '--color': 'inert',
    '--reporter': 'inert',
    '--loglevel': 'inert',
    '--test-pattern': 'inert',
    '--changed-files-ignore-pattern': 'inert',
    '--workspace-concurrency': 'inert',
    '--ignore-workspace': 'inert',
    '--no-progress': 'inert',
    '--stream': 'inert',
    '--aggregate-output': 'inert',
    '--use-stderr': 'inert',
    '--fail-if-no-match': 'inert',
    '--no-fail-if-no-match': 'inert',
    '--include-workspace-root': 'inert',
    '--no-include-workspace-root': 'inert',
    '--sort': 'inert',
    '--no-sort': 'inert',
    '--reverse': 'inert',
    '--parallel': 'inert',
  },
  subcommands: new Map([
    ['exec', PNPM_EXEC],
    ['dlx', PNPM_DLX],
  ]),
  scripts: new Map(),
  builtins: PNPM_BUILTINS,
  paths: 'program',
};
// The commands of yarn 1 (1.22.22, lib/cli.js's command table and aliases) and of yarn 4
// (4.19.0, the first word of each clipanion path), which the walk cannot tell apart: yarn
// is the program after any of them. `yarn run NAME` and a NAME that is none of them run
// the package.json script of that name, or else a binary of the project's dependencies
// (yarnpkg.com/cli/run; classic and berry probed). A first word with a slash that is no
// package name is a folder for yarn 4, which reads the words after it again there.
const YARN: SubcommandWrapper = {
  kind: 'subcommands',
  grammar: {
    short: 'vh',
    long: [
      { name: 'cwd', arg: 'required' },
      { name: 'version', arg: 'none', alias: 'v' },
      { name: 'help', arg: 'none', alias: 'h' },
      { name: 'silent', arg: 'none' },
      { name: 'offline', arg: 'none' },
      { name: 'prefer-offline', arg: 'none' },
      { name: 'json', arg: 'none' },
      { name: 'verbose', arg: 'none' },
      { name: 'no-progress', arg: 'none' },
      { name: 'non-interactive', arg: 'none' },
    ],
    permute: false,
  },
  meanings: {
    '--cwd': 'folder',
    '-v': 'alone',
    '-h': 'alone',
    '--silent': 'inert',
    '--offline': 'inert',
    '--prefer-offline': 'inert',
    '--json': 'inert',
    '--verbose': 'inert',
    '--no-progress': 'inert',
    '--non-interactive': 'inert',
  },
  subcommands: new Map(),
  // yarn 4's run: --require preloads a module in the binary's node, code the walk does
  // not read.
  scripts: new Map([
    [
      'run',
      command(
        {
          short: 'TB',
          long: [
            { name: 'inspect', arg: 'optional' },
            { name: 'inspect-brk', arg: 'optional' },
            { name: 'top-level', arg: 'none', alias: 'T' },
            { name: 'binaries-only', arg: 'none', alias: 'B' },
            { name: 'require', arg: 'required' },
            { name: 'silent', arg: 'none' },
          ],
          permute: false,
        },
        {
          '--inspect': 'inert',
          '--inspect-brk': 'inert',
          '-T': 'inert',
          '-B': 'inert',
          '--require': 'refused',
          '--silent': 'inert',
        },
      ),
    ],
  ]),
  builtins: new Set([
    'access',
    'add',
    'audit',
    'autoclean',
    'bin',
    'cache',
    'check',
    'config',
    'constraints',
    'create',
    'dedupe',
    'dlx',
    'exec',
    'explain',
    'generate-lock-entry',
    'generateLockEntry',
    'global',
    'help',
    'import',
    'info',
    'init',
    'install',
    'licenses',
    'link',
    'list',
    'lockfile',
    'login',
    'logout',
    'node',
    'npm',
    'outdated',
    'owner',
    'pack',
    'patch',
    'patch-commit',
    'plugin',
    'policies',
    'prune',
    'publish',
    'rebuild',
    'remove',
    'search',
    'set',
    'stage',
    'tag',
    'team',
    'unlink',
    'unplug',
    'up',
    'upgrade',
    'upgrade-interactive',
    'upgradeInteractive',
    'version',
    'versions',
    'why',
    'workspace',
    'workspaces',
  ]),
  paths: 'folder',
};
// xargs runs its command with more operands from stdin, so it is no wrapper: see the walk.
export const WRAPPERS: ReadonlyMap<string, Wrapper> = new Map<string, Wrapper>([
  ...PRECOMMANDS,
  [
    'exec',
    // bash's exec -c runs the command with an empty environment.
    command(
      { short: 'cla:', long: [], permute: false },
      { '-c': 'clear-environment', '-l': 'inert', '-a': 'inert' },
      NONE,
      { path: false },
    ),
  ],
  ['time', TIME],
  ['timeout', timeout],
  ['gtimeout', timeout],
  // GNU nice reads -N and --N before its options (nice.c).
  [
    'nice',
    command(NICE, { ...GNU, '-n': 'inert' }, NONE, { legacy: /^--?\d+$/ }),
  ],
  [
    'env',
    command(
      ENV,
      {
        ...GNU,
        '-C': 'folder',
        '-S': 'split',
        '-i': 'clear-environment',
        '-': 'clear-environment-and-may-end',
        '-u': 'unset',
        '--env0-from': 'read-environment',
        '-a': 'inert',
        '-v': 'inert',
        '-0': 'inert',
        // Apple's -P searches its value for the program, as PATH does.
        '-P': 'inert',
        '--block-signal': 'inert',
        '--default-signal': 'inert',
        '--ignore-signal': 'inert',
        '--list-signal-handling': 'inert',
        '--quoting-style': 'inert',
        // GNU env takes a blank as an option only to stop with a usage error, as a
        // shebang line with options and no -S gives it.
        '- ': 'alone',
        '-\t': 'alone',
        '-\n': 'alone',
        '-\v': 'alone',
        '-\f': 'alone',
        '-\r': 'alone',
      },
      // GNU env takes any word that holds a `=` (env.c main). Apple's env stops with an error
      // at one with an empty name, which setenv refuses, so it starts no program there.
      { kind: 'assignments', pattern: /=/ },
    ),
  ],
  [
    'caffeinate',
    command(CAFFEINATE, {
      '-h': 'alone',
      '-m': 'inert',
      '-d': 'inert',
      '-i': 'inert',
      '-s': 'inert',
      '-u': 'inert',
      '-t': 'inert',
      '-w': 'inert',
    }),
  ],
  ['nohup', command(NOHUP, GNU)],
  // busybox runs the applet its next word names, by its name or a path to it (applets.c
  // busybox_main, 1.37.0). It reads an option only as that word, and each one prints or
  // installs, and runs no applet; -s is of --install.
  [
    'busybox',
    command(
      {
        short: 's',
        long: [
          { name: 'help', arg: 'none' },
          { name: 'install', arg: 'none' },
          { name: 'list', arg: 'none' },
          { name: 'list-full', arg: 'none' },
          { name: 'show', arg: 'none' },
        ],
        permute: false,
      },
      {
        '--help': 'alone',
        '--install': 'alone',
        '--list': 'alone',
        '--list-full': 'alone',
        '--show': 'alone',
        '-s': 'alone',
      },
    ),
  ],
  // sudo(8): -e edits files, -l lists, -v, -V and -K run no command, and -h with no
  // value prints the help. -i starts the command in the target user's home and -R in
  // another root. sudo reads a VAR=value among its options, as parse_args.c's is_envar
  // says: a word with a `=` that starts with neither `/` nor `=`.
  [
    'sudo',
    command(
      SUDO,
      {
        '-D': 'folder',
        '-i': 'unknown-folder',
        '-R': 'unknown-folder',
        '-e': 'alone',
        '-l': 'alone',
        '-K': 'alone',
        '-V': 'alone',
        '-v': 'alone',
        '-h': 'alone-without-value',
        '-A': 'inert',
        '-a': 'inert',
        '-B': 'inert',
        '-b': 'inert',
        '-C': 'inert',
        '-c': 'inert',
        '-E': 'preserve-environment',
        '-g': 'inert',
        '-H': 'inert',
        '-k': 'inert',
        '-N': 'inert',
        '-n': 'inert',
        '-P': 'inert',
        '-p': 'inert',
        '-r': 'inert',
        '-S': 'inert',
        '-s': 'inert',
        '-T': 'inert',
        '-t': 'inert',
        '-U': 'inert',
        '-u': 'inert',
        '--host': 'inert',
      },
      { kind: 'assignments-among-options', pattern: /^[^/=][^=]*=/ },
      { edits: sudoPolicy },
    ),
  ],
  // OpenBSD doas(1): -C checks a config, -L clears a login, -s runs a shell.
  [
    'doas',
    command(
      DOAS,
      {
        '-C': 'alone',
        '-L': 'alone',
        '-s': 'alone',
        '-a': 'inert',
        '-n': 'inert',
        '-u': 'inert',
      },
      NONE,
      { edits: DOAS_POLICY },
    ),
  ],
  [
    'setsid',
    command(SETSID, {
      ...UTIL_LINUX,
      '-c': 'inert',
      '-f': 'inert',
      '-w': 'inert',
    }),
  ],
  // stdbuf puts its library in the preload variable of the system and gives it the modes
  // in _STDBUF_I, _STDBUF_O and _STDBUF_E (stdbuf.c set_LD_PRELOAD).
  [
    'stdbuf',
    command(STDBUF, {
      ...GNU,
      '-i': { sets: ['_STDBUF_I', ...PRELOAD] },
      '-o': { sets: ['_STDBUF_O', ...PRELOAD] },
      '-e': { sets: ['_STDBUF_E', ...PRELOAD] },
    }),
  ],
  // flock -? stops with a usage error, as any letter it does not know.
  [
    'flock',
    command(
      FLOCK,
      {
        ...UTIL_LINUX,
        '-?': 'alone',
        '-s': 'inert',
        '-e': 'inert',
        '-x': 'inert',
        '-n': 'inert',
        '-o': 'inert',
        '-F': 'inert',
        '-u': 'inert',
        '-w': 'inert',
        '-E': 'inert',
        '--fcntl': 'inert',
        '--length': 'inert',
        '--start': 'inert',
        '--verbose': 'inert',
      },
      { kind: 'lock-file' },
    ),
  ],
  // util-linux ionice(1): -p, -P and -u act on running processes, not on a command.
  [
    'ionice',
    command(IONICE, {
      ...UTIL_LINUX,
      '-p': 'alone',
      '-P': 'alone',
      '-u': 'alone',
      '-c': 'inert',
      '-n': 'inert',
      '-t': 'inert',
    }),
  ],
  // GNU chroot(1): the command starts in the new root, or with --skip-chdir in the
  // caller's folder, which chroot.c allows only when the new root is the old one.
  [
    'chroot',
    command(
      CHROOT,
      {
        ...GNU,
        '--skip-chdir': 'stay',
        '-G': 'inert',
        '-g': 'inert',
        '-u': 'inert',
        '--groups': 'inert',
        '--userspec': 'inert',
      },
      { kind: 'root' },
    ),
  ],
  // script(1): util-linux `script [options] [FILE] -c COMMAND` and BSD
  // `script [-aeFkqr] [FILE [COMMAND…]]`, whose -p plays a recorded session back.
  [
    'script',
    command(
      SCRIPT,
      {
        ...UTIL_LINUX,
        '-c': 'call',
        '-p': 'alone',
        '-a': 'inert',
        '-B': 'inert',
        '-e': 'inert',
        '-E': 'inert',
        '-f': 'inert',
        '-I': 'inert',
        '-O': 'inert',
        '-o': 'inert',
        '-q': 'inert',
        '-m': 'inert',
        '-T': 'inert',
        '-t': 'inert',
        '-d': 'inert',
        '-F': 'inert',
        '-k': 'inert',
        '-r': 'inert',
        '--force': 'inert',
      },
      { kind: 'optional', again: true },
    ),
  ],
  ['npx', { kind: 'npm', runs: 'npx' }],
  ['npm', { kind: 'npm', runs: 'npm' }],
  ['pnpx', PNPM_DLX],
  ['pnpm', PNPM],
  ['pn', PNPM],
  ['yarn', YARN],
  // bun.com/docs/pm/bunx.
  [
    'bunx',
    command(
      {
        short: 'p:',
        long: [
          { name: 'bun', arg: 'none' },
          { name: 'no-install', arg: 'none' },
          { name: 'verbose', arg: 'none' },
          { name: 'silent', arg: 'none' },
          { name: 'package', arg: 'required', alias: 'p' },
        ],
        permute: false,
      },
      {
        '-p': 'inert',
        '--bun': 'inert',
        '--no-install': 'inert',
        '--verbose': 'inert',
        '--silent': 'inert',
      },
    ),
  ],
]);

// What a wrapper does to the environment of its command, in order: env -i,
// --ignore-environment or `-` empty it; -u NAME unsets NAME (null when the walk does not
// know it); the word at `at`, a NAME=value operand, sets NAME; every variable but those of
// `keep` becomes one the walk does not know (env --env0-from, which reads a file, and the
// policy of sudo and doas); the variables `names` do (stdbuf's preload); each of `names`
// may be unset, or each exported function (`BASH_FUNC_NAME%%`) is (sudo's policy); or any
// variable it does not hold may be set (sudo -E's env_file and PAM).
export type EnvironmentEdit =
  | { readonly kind: 'clear' }
  | { readonly kind: 'unknown'; readonly keep: readonly string[] }
  | { readonly kind: 'vary'; readonly names: readonly string[] }
  | { readonly kind: 'unset'; readonly name: string | null }
  | { readonly kind: 'may-unset'; readonly names: readonly string[] }
  | { readonly kind: 'unset-functions' }
  | { readonly kind: 'may-set' }
  | { readonly kind: 'set'; readonly at: number };

// What a wrapper and its options leave: the index of the next word, with the folders its
// options name (null for one the walk does not know), each option with its value and what
// it does to the environment; for npm, the index of its command in the words as npm
// orders them (its options after the command move in front of it, and the `--` it drops
// too); the string of env's first -S, in the word before `next`, with the index of the word
// that holds the -S, the letters before it in that word, and the variables that a -u before it
// unsets, or a string that the walk does not know; the script of a runner's -c option; for a
// runner in shell mode, the index of the words it joins into a script; the shell npm starts
// with no command, which reads its script from stdin; or an option its synopsis does not have,
// after which the walk cannot tell an option's value from the command. An option's script
// and npm's shell have no changes of the environment: no option of script, su or flock
// makes one, and npm's --node-gyp is refused with either (npm-exec.ts).
export type Unwrapped =
  | {
      readonly kind: 'next';
      readonly at: number;
      readonly folders: readonly (string | null)[];
      readonly options: readonly Option[];
      readonly edits: readonly EnvironmentEdit[];
    }
  | {
      readonly kind: 'reordered';
      readonly at: number;
      readonly folders: readonly (string | null)[];
      readonly words: readonly Lexeme[];
      readonly edits: readonly EnvironmentEdit[];
    }
  | {
      readonly kind: 'stdin';
      readonly folders: readonly (string | null)[];
    }
  | {
      readonly kind: 'split';
      readonly string: string;
      readonly at: number;
      readonly cluster: string;
      readonly next: number;
      readonly edits: readonly EnvironmentEdit[];
    }
  | { readonly kind: 'unknown-text' }
  | {
      readonly kind: 'call';
      readonly script: string | null;
      readonly folders: readonly (string | null)[];
    }
  | {
      readonly kind: 'shell';
      readonly at: number;
      readonly folders: readonly (string | null)[];
      readonly edits: readonly EnvironmentEdit[];
    }
  | { readonly kind: 'unknown-option'; readonly option: string };

type Refusal = Extract<Unwrapped, { kind: 'unknown-option' }>;

// What a wrapper read with its own grammar leaves: npm's parser alone reorders the words or
// finds a shell that reads stdin (see npmRunner).
type GrammarUnwrapped = Exclude<Unwrapped, { kind: 'reordered' | 'stdin' }>;

// What runs after a wrapper's options from `from` on: `next` is null where an operand of its
// synopsis is missing, an option says that no command follows, or a package manager is itself
// the program. npm's runners are read with npm's parser, which the walk loads first
// (`npmRunner`). The walk reads the words before a command again (see splitCommand in
// walk.ts), and only there: with no command after them, or with a script in its place, they
// are read as `once`.
export function unwrap(
  wrapper: Exclude<Wrapper, NpmRunner>,
  words: readonly Lexeme[],
  from: number,
): Subcommand {
  const read = (reading: Reading): Subcommand =>
    wrapper.kind === 'subcommands'
      ? unwrapSubcommand(wrapper, words, from, reading)
      : {
          subcommand: null,
          script: false,
          next: commandOptions(wrapper, words, from, reading),
        };
  const taken = read('again');
  return taken.next?.kind === 'next' && taken.next.at < words.length
    ? taken
    : read('once');
}

// The words after the options of a program that starts a command (xargs, ssh, watch, su),
// read from the fields of its words (see eachField in walk.ts).
export const programOptions = (
  program: CommandWrapper,
  words: readonly Lexeme[],
): Unwrapped | null => commandOptions(program, words, 1, 'once');

// The words after npx's or `npm exec`'s options from `from` on, read with npm's parser, as
// `unwrap` reads them for any other wrapper. The walk reads every word of it again (see
// Found in walk.ts), and npm's options and subcommand decide what runs: a word after a
// subcommand that is not exec changes nothing.
export function npmRunner(
  npm: NpmParser,
  { runs }: NpmRunner,
  words: readonly Lexeme[],
  from: number,
): Unwrapped | null {
  const given = words.slice(from);
  const texts: string[] = [];
  for (const { value, written } of given) {
    const text = unquote(written);
    if (value !== null) texts.push(value);
    else if (!text.startsWith('-')) texts.push(`${UNKNOWN}${text}`);
    // An option whose name the walk knows and whose value it does not: --call="$s".
    else if (/^-[\w.:@/-]+=/.test(text)) {
      const at = text.indexOf('=') + 1;
      texts.push(`${text.slice(0, at)}${UNKNOWN}${text.slice(at)}`);
    } else return { kind: 'unknown-option', option: text };
  }
  const exec = npmExec(npm, runs, texts);
  if (exec.kind === 'none')
    return shifting(given.slice(0, exec.reads), 'again');
  if (exec.kind === 'unknown-option') return exec;
  const run = exec.kind === 'command' ? exec.words : [];
  const command = new Set(run);
  const own = given.filter((_, i) => !command.has(i));
  const shifted = shifting(own, 'again');
  if (shifted !== null) return shifted;
  // The word npm reads as the command may be one of its options (see unreadOption).
  const [first] = run;
  if (first !== undefined) {
    const word = nth(given, first);
    const open = !given.slice(0, first).some(({ value }) => value === '--');
    if (open && mayBeOption(word))
      return { kind: 'unknown-option', option: word.written };
  }
  // npm runs in the workspace that holds the folder it starts in, or in one that an
  // option, the environment or an .npmrc names: a folder the walk does not know.
  const folders = [null];
  if (exec.kind === 'stdin') return { kind: 'stdin', folders };
  if (exec.kind === 'call')
    return {
      kind: 'call',
      script: exec.script.includes(UNKNOWN) ? null : exec.script,
      folders,
    };
  return {
    kind: 'reordered',
    at: from + own.length,
    folders,
    words: [
      ...words.slice(0, from),
      ...own,
      ...exec.words.map((i) => nth(given, i)),
    ],
    // npm exports a key its command line gives as npm_config_* (@npmcli/config
    // set-envs.js).
    edits: exec.nodeGyp
      ? [{ kind: 'vary', names: ['npm_config_node_gyp'] }]
      : [],
  };
}

// The options of a wrapper read with its grammar, and what they mean: the folders, the
// changes of the environment, the script an option gives sh in place of the command,
// whether the command's words are a script, whether the caller's folder stays, or that no
// command follows, or what runs in its place.
type Meant =
  | {
      readonly kind: 'options';
      readonly at: number;
      readonly options: readonly Option[];
      readonly folders: readonly (string | null)[];
      readonly edits: readonly EnvironmentEdit[];
      readonly call: { readonly script: string | null } | null;
      readonly shell: boolean;
      readonly stay: boolean;
    }
  | { readonly kind: 'alone' }
  | Extract<Unwrapped, { kind: 'split' | 'unknown-text' | 'unknown-option' }>;

// The word before `at` is the `--` that ended the options, as getopt's callers test it
// (ssh's opt_terminated, sudo's got_end_of_args). A last option whose value is not there
// leaves `at` one past the end of the words (`env -u`), where no word stands before it.
function ended(words: readonly Token[], at: number): boolean {
  const before = words[at - 1];
  return before !== undefined && unquote(before.written) === '--';
}

// The refusal of words a wrapper read, each as one option, value or operand, where the shell
// may make none or several of one: the words after it then stand elsewhere, so the walk
// cannot tell an option's value from the command (`env -u $x echo git push` with an empty x
// unsets echo and runs git push). Null where each is one word, or read `again` as the
// fields of a value the walk knows.
function shifting(read: readonly Lexeme[], reading: Reading): Refusal | null {
  const word = read.find(
    (word) =>
      mayShift(word) &&
      (reading === 'once' ||
        word.value === null ||
        word.fields === null ||
        holdsPattern(word.node)),
  );
  return word === undefined
    ? null
    : { kind: 'unknown-option', option: word.written };
}

// The refusal of the word that the options of `read` stop at, where the walk does not know its
// value and it may be an option too: the program then reads on past it, so the walk cannot
// tell the command, the host, the image or another operand from an option's value (`ssh "$o" h
// git push` with o=-v runs git push on h). No word after a `--` is an option.
function unreadOption(
  words: readonly Token[],
  read: Extract<Read, { kind: 'options' }>,
): Refusal | null {
  const word = words[read.at];
  const over = ended(words, read.at) && read.options.at(-1)?.next !== read.at;
  return word === undefined || over || !mayBeOption(word)
    ? null
    : { kind: 'unknown-option', option: word.written };
}

// The refusal of the first word that is no assignment where a wrapper reads `NAME=value` words,
// where the walk does not know its value: it may hold a `=` and be one more of them, whatever it
// starts with (probed: `x=B=2; env A=1 "$x" git push` and `env -- ./a$x git push` run git push).
// A `=` inside an expansion makes it none (probed: `x=c=git; env A=1 "${x#*=}" push` runs git
// push), so each reader tests its masked text.
const unreadAssignment = (word: Lexeme | undefined): Refusal | null =>
  word?.value === null
    ? { kind: 'unknown-option', option: word.written }
    : null;

// What one -E or --preserve-env option keeps: the names it lists (sudo skips an empty one:
// strtok_r in parse_env_list, parse_args.c), a value the walk could not split off (it has
// an `=`) is names it does not know, and a bare one keeps all.
function preservedBy(option: Option, words: readonly Token[]): Preserved {
  if (option.value !== null)
    return {
      kind: 'names',
      names: option.value.split(',').filter((name) => name !== ''),
    };
  if (unquote(nth(words, option.at).written).includes('='))
    return { kind: 'unknown' };
  return { kind: 'all' };
}

// env at its first -S, null where `options` hold none. env reads the words it makes of the
// string before those after it, so the options after the string are not read yet (see
// pastSplits in walk.ts). Apple's env unsets a -u as it reads it, so before it reads the
// ${NAME} of a later -S (env.c main), and GNU env once it has read every option
// (unset_envvars). After a `-` Apple's env reads an -S, and GNU env a program of that name.
function atSplit(
  wrapper: CommandWrapper | SubcommandWrapper,
  words: readonly Lexeme[],
  from: number,
  options: readonly Option[],
  reading: Reading,
): Extract<
  Unwrapped,
  { kind: 'split' | 'unknown-text' | 'unknown-option' }
> | null {
  const split = options.find(({ name }) => wrapper.meanings[name] === 'split');
  if (split === undefined) return null;
  const { value, at, cluster, next } = split;
  const shifted = shifting(words.slice(from, next), reading);
  if (shifted !== null) return shifted;
  const before = options.slice(0, options.indexOf(split));
  if (value === null || before.some(({ name }) => name === '-'))
    return { kind: 'unknown-text' };
  return {
    kind: 'split',
    string: value,
    at,
    cluster,
    next,
    edits: before
      .filter(({ name }) => wrapper.meanings[name] === 'unset')
      .map(({ value: name }) => ({ kind: 'unset', name })),
  };
}

function meant(
  wrapper: CommandWrapper | SubcommandWrapper,
  words: readonly Lexeme[],
  from: number,
  reading: Reading,
): Meant {
  let at = from;
  let unread: Refusal | null = null;
  if (wrapper.kind === 'command' && wrapper.legacy !== undefined)
    while (
      at < words.length &&
      wrapper.legacy.test(unquote(nth(words, at).written))
    )
      at += 1;
  const options: Option[] = [];
  const assigned: EnvironmentEdit[] = [];
  for (;;) {
    const read = readOptions(wrapper.grammar, words, at);
    const split = atSplit(wrapper, words, from, read.options, reading);
    if (split !== null) return split;
    if (read.kind === 'unknown-option') return read;
    options.push(...read.options);
    at = read.at;
    if (wrapper.kind !== 'command' || wrapper.operands.kind !== 'rest')
      unread = unreadOption(words, read);
    if (unread !== null) break;
    const among =
      wrapper.kind === 'command' &&
      wrapper.operands.kind === 'assignments-among-options'
        ? wrapper.operands.pattern
        : null;
    if (among === null || at >= words.length || ended(words, at)) break;
    const word = nth(words, at);
    if (!among.test(word.masked)) {
      // A path is never an assignment for sudo.
      if (!word.masked.startsWith('/')) unread = unreadAssignment(word);
      break;
    }
    assigned.push({ kind: 'set', at });
    at += 1;
  }
  const shifted = shifting(words.slice(from, at), reading);
  if (shifted !== null) return shifted;
  const folders: (string | null)[] = [];
  const edits: EnvironmentEdit[] = [];
  let preserved = NOTHING_PRESERVED;
  let call: { readonly script: string | null } | null = null;
  let shell = false;
  let alone = false;
  let stay = false;
  let lost = false;
  for (const option of options) {
    const effect = wrapper.meanings[option.name];
    if (typeof effect === 'object') {
      edits.push({ kind: 'vary', names: effect.sets });
      continue;
    }
    switch (effect) {
      case 'folder':
        folders.push(option.value);
        break;
      case 'call':
        call = { script: option.value };
        break;
      case 'shell':
        shell = true;
        break;
      case 'alone':
        alone = true;
        break;
      case 'alone-without-value':
        if (option.value === null) alone = true;
        break;
      case 'clear-environment-and-may-end':
        // GNU env runs the word after its first `-`, also one that starts with `-` (env.c
        // main), and Apple's env goes on reading options there.
        if (!alone && option.next !== at)
          return { kind: 'unknown-option', option: option.name };
        edits.push({ kind: 'clear' });
        break;
      case 'clear-environment':
        edits.push({ kind: 'clear' });
        break;
      case 'unset':
        edits.push({ kind: 'unset', name: option.value });
        break;
      case 'read-environment':
        edits.push({ kind: 'unknown', keep: [] });
        break;
      case 'preserve-environment':
        preserved = joinPreserved(preserved, preservedBy(option, words));
        break;
      case 'unknown-folder':
        lost = true;
        break;
      case 'stay':
        stay = true;
        break;
      // atSplit returned at the first one.
      case 'split':
      case 'inert':
      case 'walked':
        break;
      case 'refused':
      case undefined:
        return { kind: 'unknown-option', option: option.name };
    }
  }
  if (lost) folders.push(null);
  if (alone) return { kind: 'alone' };
  if (unread !== null) return unread;
  return {
    kind: 'options',
    at,
    options,
    folders,
    edits: [
      ...(wrapper.kind === 'command' ? wrapper.edits(preserved) : []),
      ...edits,
      ...assigned,
    ],
    call,
    shell,
    stay,
  };
}

// What runs past a package manager's options: the subcommand that runs (`exec` of `pnpm -C
// a exec tsc`), null for a name; `script` says a package.json script of the program's name
// may run in its place (`pnpm nx`, `yarn run nx`). Any other wrapper has a null `subcommand`
// and no `script`.
export interface Subcommand {
  readonly subcommand: string | null;
  readonly script: boolean;
  readonly next: GrammarUnwrapped | null;
}

// A package manager's options, then its command with its own options, as `unwrap` reads
// them: null where the manager is the program (a builtin, or its options end the words).
// After an option the manager does not have, the walk cannot tell its value from the
// command, which matters only where a word after it may run a program: a name, or a word
// that may hold one beside it (`pnpm --dir=$x install` with x='a exec rm').
function unwrapSubcommand(
  wrapper: SubcommandWrapper,
  words: readonly Lexeme[],
  from: number,
  reading: Reading,
): Subcommand {
  const before = meant(wrapper, words, from, reading);
  const ends = (next: GrammarUnwrapped | null): Subcommand => ({
    subcommand: null,
    script: false,
    next,
  });
  if (before.kind === 'unknown-option')
    return ends(
      words.slice(from).some((word) => {
        const name = unquote(word.written);
        return (
          mayShift(word) ||
          (!name.startsWith('-') && !wrapper.builtins.has(name))
        );
      })
        ? before
        : null,
    );
  if (before.kind === 'alone') return ends(null);
  if (before.kind !== 'options') return ends(before);
  const word = words[before.at];
  if (word === undefined) return ends(null);
  const name = unquote(word.written);
  if (wrapper.builtins.has(name)) return ends(null);
  const joined = (after: GrammarUnwrapped | null): GrammarUnwrapped | null => {
    if (after === null || !('folders' in after)) return after;
    const folders = [...before.folders, ...after.folders];
    if (after.kind === 'call') return { ...after, folders };
    const edits = [...before.edits, ...after.edits];
    return after.kind === 'next'
      ? {
          ...after,
          folders,
          options: [...before.options, ...after.options],
          edits,
        }
      : { ...after, folders, edits };
  };
  const then = wrapper.subcommands.get(name);
  if (then !== undefined)
    return {
      subcommand: name,
      script: false,
      next: joined(commandOptions(then, words, before.at + 1, reading)),
    };
  const scripts = wrapper.scripts.get(name);
  if (scripts !== undefined) {
    const after = commandOptions(scripts, words, before.at + 1, reading);
    return {
      subcommand: name,
      script: after?.kind === 'next',
      next: joined(after),
    };
  }
  // yarn 4 reads a first word with a slash that is no package name (@scope/name) as the
  // folder to read the words after it in.
  if (
    wrapper.paths === 'folder' &&
    /[\\/]/.test(name) &&
    !/^@[^/]+\/[^/]+$/.test(name)
  ) {
    const shifted = shifting([word], reading);
    if (shifted !== null) return ends(shifted);
    const again = unwrapSubcommand(wrapper, words, before.at + 1, reading);
    const after = again.next;
    if (after === null || !('folders' in after)) return again;
    return {
      ...again,
      next: joined({ ...after, folders: [word.value, ...after.folders] }),
    };
  }
  return {
    subcommand: null,
    script: true,
    next: {
      kind: 'next',
      at: before.at,
      folders: before.folders,
      options: before.options,
      edits: before.edits,
    },
  };
}

// A duration as timeout reads it: a number strtod takes (a decimal or hex float with its
// exponent, inf or infinity), then one of the units s, m, h and d; or a variable's value.
const DURATION =
  /^(?:\s*\+?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|0x(?:[\da-f]+(?:\.[\da-f]*)?|\.[\da-f]+)(?:p[+-]?\d+)?|inf(?:inity)?)[smhd]?|\$\{?[A-Z_]\w*\}?)$/i;

// A word that looks like an option, before a `--`, from `at` on: where the owners' getopts
// disagree on reading options after an operand, the line can be read both ways.
const optionAfterOperand = (
  words: readonly Token[],
  at: number,
): string | null => {
  for (let i = at; i < words.length; i += 1) {
    const word = unquote(nth(words, i).written);
    if (word === '--') return null;
    if (/^-./.test(word)) return word;
  }
  return null;
};

function commandOptions(
  wrapper: CommandWrapper,
  words: readonly Lexeme[],
  from: number,
  reading: Reading,
): GrammarUnwrapped | null {
  const options = meant(wrapper, words, from, reading);
  if (options.kind === 'alone') return null;
  if (options.kind !== 'options') return options;
  let j = options.at;
  const written = (i: number) => unquote(words[i]?.written ?? '');
  const folders = [...options.folders];
  const edits = [...options.edits];
  const operands = wrapper.operands;
  const shifted = () => shifting(words.slice(options.at, j), reading);
  switch (operands.kind) {
    case 'none':
    case 'rest':
      break;
    case 'assignments': {
      // A `-` is an option of env's grammar, so one here stands after a `--`. GNU env still
      // reads it as -i and goes on (env.c main), and Apple's env runs a program of that name.
      if (written(j) === '-') return { kind: 'unknown-option', option: '-' };
      while (j < words.length && operands.pattern.test(nth(words, j).masked)) {
        edits.push({ kind: 'set', at: j });
        j += 1;
      }
      const unread = unreadAssignment(words[j]);
      if (unread !== null) return unread;
      break;
    }
    case 'assignments-among-options':
      break;
    case 'duration':
      if (j >= words.length) return null;
      // timeout stops with a usage error at a word that is no duration, but the walk
      // cannot tell such a word from a form of strtod it does not match.
      if (!DURATION.test(written(j)))
        return { kind: 'unknown-option', option: written(j) };
      j += 1;
      break;
    case 'root':
      if (j >= words.length) return null;
      if (!options.stay) folders.push(nth(words, j).value);
      j += 1;
      break;
    case 'lock-file': {
      if (j >= words.length) return null;
      j += 1;
      const command = words[j];
      if (command !== undefined && mayBeOption(command))
        return { kind: 'unknown-option', option: command.written };
      if (written(j) === '-c' || written(j) === '--command') {
        const script = words[j + 1];
        return (
          shifted() ?? {
            kind: 'call',
            script:
              script === undefined || mayShift(script) ? null : script.value,
            folders,
          }
        );
      }
      break;
    }
    case 'one':
    case 'optional': {
      if (operands.kind === 'one' && j >= words.length) return null;
      const at = Math.min(j + 1, words.length);
      // After a `--` before the operand, getopt reads no option again.
      const over = !operands.again || at === j || ended(words, j);
      j = at;
      if (over) break;
      // The words after ssh's host are a script for the host, which the walk does not know
      // where it does not know one of them; those after su's user or script's file may still
      // be options.
      const after =
        shifted() ??
        commandOptions(
          {
            ...wrapper,
            operands: operands.kind === 'one' ? REST : NONE,
            edits: NO_EDITS,
          },
          words,
          at,
          reading,
        );
      if (after === null || !('folders' in after)) return after;
      folders.push(...after.folders);
      if (after.kind === 'next' && options.call !== null)
        return { kind: 'call', script: options.call.script, folders };
      if (after.kind === 'call') return { ...after, folders };
      edits.push(...after.edits);
      return after.kind === 'next'
        ? {
            ...after,
            folders,
            options: [...options.options, ...after.options],
            edits,
          }
        : { ...after, folders, edits };
    }
  }
  const refused = shifted();
  if (refused !== null) return refused;
  if (wrapper.grammar.permute === 'owners-differ' && !ended(words, j)) {
    const option = optionAfterOperand(words, j);
    if (option !== null) return { kind: 'unknown-option', option };
  }
  if (options.call !== null)
    return { kind: 'call', script: options.call.script, folders };
  return options.shell
    ? { kind: 'shell', at: j, folders, edits }
    : { kind: 'next', at: j, folders, options: options.options, edits };
}

// The programs that run a command given in their words, which the walk yields as a
// simple command of its own. xargs adds operands from stdin after the command's words.
// --process-slot-var gives the command a variable the walk does not set.
export const XARGS = command(XARGS_GRAMMAR, {
  '-h': 'alone',
  '-v': 'alone',
  '--process-slot-var': 'refused',
  '-0': 'inert',
  '-a': 'inert',
  '-E': 'inert',
  '-e': 'inert',
  '-i': 'inert',
  '-I': 'inert',
  '-l': 'inert',
  '-L': 'inert',
  '-n': 'inert',
  '-o': 'inert',
  '-p': 'inert',
  '-r': 'inert',
  '-s': 'inert',
  '-t': 'inert',
  '-x': 'inert',
  '-P': 'inert',
  '-d': 'inert',
  '-J': 'inert',
  '-R': 'inert',
  '-S': 'inert',
});
// ssh's options, then the host, then its options again unless a `--` came before the
// host (ssh.c `goto again`): the words after them are the command the remote shell runs.
// -V, -G, -Q and -Z print and exit; the walk reads -o and -F where it reads ssh.
export const SSH = command(
  SSH_GRAMMAR,
  {
    '-V': 'alone',
    '-G': 'alone',
    '-Q': 'alone',
    '-Z': 'alone',
    '-o': 'walked',
    '-F': 'walked',
    '-1': 'inert',
    '-2': 'inert',
    '-4': 'inert',
    '-6': 'inert',
    '-A': 'inert',
    '-C': 'inert',
    '-K': 'inert',
    '-M': 'inert',
    '-N': 'inert',
    '-T': 'inert',
    '-X': 'inert',
    '-Y': 'inert',
    '-a': 'inert',
    '-f': 'inert',
    '-g': 'inert',
    '-k': 'inert',
    '-n': 'inert',
    '-q': 'inert',
    '-s': 'inert',
    '-t': 'inert',
    '-v': 'inert',
    '-x': 'inert',
    '-y': 'inert',
    '-B': 'inert',
    '-D': 'inert',
    '-E': 'inert',
    '-I': 'inert',
    '-J': 'inert',
    '-L': 'inert',
    '-O': 'inert',
    '-P': 'inert',
    '-R': 'inert',
    '-S': 'inert',
    '-W': 'inert',
    '-b': 'inert',
    '-c': 'inert',
    '-e': 'inert',
    '-i': 'inert',
    '-l': 'inert',
    '-m': 'inert',
    '-p': 'inert',
    '-w': 'inert',
  },
  { kind: 'one', again: true },
);
// su [options] [-] [USER [ARGUMENT…]], whose -c gives the user's shell a script. The
// arguments after the user go to that shell. A login (-, -l) starts in the user's home.
export const SU = command(
  SU_GRAMMAR,
  {
    ...UTIL_LINUX,
    '-c': 'call',
    '-C': 'call',
    '-l': 'unknown-folder',
    '-': 'unknown-folder',
    '-f': 'inert',
    '-g': 'inert',
    '-G': 'inert',
    '-m': 'inert',
    '-p': 'inert',
    '-P': 'inert',
    '-T': 'inert',
    '-s': 'inert',
    '-u': 'inert',
    '-w': 'inert',
  },
  { kind: 'optional', again: true },
);
// watch's options, then the command it runs through sh -c, or with -x as its words.
export const WATCH = command(WATCH_GRAMMAR, {
  '-h': 'alone',
  '-v': 'alone',
  '-x': 'walked',
  '-b': 'inert',
  '-C': 'inert',
  '-c': 'inert',
  '-e': 'inert',
  '-f': 'inert',
  '-d': 'inert',
  '-g': 'inert',
  '-q': 'inert',
  '-n': 'inert',
  '-p': 'inert',
  '-r': 'inert',
  '-s': 'inert',
  '-t': 'inert',
  '-w': 'inert',
});
// The find actions that run a command up to `;` or `{} +`; -execdir and -okdir run it in
// the folder of each file.
export const FIND_RUNS: ReadonlyMap<string, 'here' | 'file'> = new Map([
  ['-exec', 'here'],
  ['-ok', 'here'],
  ['-execdir', 'file'],
  ['-okdir', 'file'],
]);

// docker's options, read by Go's pflag: a long option that takes no value takes `=true`
// or `=false`, so it is optional here.
const switches = (...names: string[]) =>
  names.map((name) => ({ name, arg: 'optional' as const }));
const values = (...names: string[]) =>
  names.map((name) => ({ name, arg: 'required' as const }));
const aliased = (
  options: readonly { name: string; arg: 'optional' | 'required' }[],
  aliases: Readonly<Record<string, string>>,
) =>
  options.map((option) => {
    const alias = aliases[option.name];
    return alias === undefined ? option : { ...option, alias };
  });

// docker's own options before the subcommand (`docker --help`, Docker 28): --help and
// --version print and exit.
const DOCKER_GLOBAL = command(
  {
    short: 'Dc:H:l:hv',
    long: aliased(
      [
        ...switches('debug', 'help', 'tls', 'tlsverify', 'version'),
        ...values(
          'config',
          'context',
          'host',
          'log-level',
          'tlscacert',
          'tlscert',
          'tlskey',
        ),
      ],
      {
        debug: 'D',
        context: 'c',
        host: 'H',
        'log-level': 'l',
        help: 'h',
        version: 'v',
      },
    ),
    permute: false,
  },
  {
    '-h': 'alone',
    '-v': 'alone',
    '-D': 'inert',
    '-c': 'inert',
    '-H': 'inert',
    '-l': 'inert',
    '--tls': 'inert',
    '--tlsverify': 'inert',
    '--config': 'inert',
    '--tlscacert': 'inert',
    '--tlscert': 'inert',
    '--tlskey': 'inert',
  },
);
// The options of `docker run` and `docker exec` (`docker run --help`, Docker 28).
const DOCKER_RUN: Grammar = {
  short: 'ditPqa:c:e:h:l:m:p:u:v:w:',
  long: [
    ...switches(
      'detach',
      'disable-content-trust',
      'help',
      'init',
      'interactive',
      'no-healthcheck',
      'oom-kill-disable',
      'privileged',
      'publish-all',
      'quiet',
      'read-only',
      'rm',
      'sig-proxy',
      'tty',
      'use-api-socket',
    ),
    ...values(
      'add-host',
      'annotation',
      'attach',
      'blkio-weight',
      'blkio-weight-device',
      'cap-add',
      'cap-drop',
      'cgroup-parent',
      'cgroupns',
      'cidfile',
      'cpu-period',
      'cpu-quota',
      'cpu-rt-period',
      'cpu-rt-runtime',
      'cpu-shares',
      'cpus',
      'cpuset-cpus',
      'cpuset-mems',
      'detach-keys',
      'device',
      'device-cgroup-rule',
      'device-read-bps',
      'device-read-iops',
      'device-write-bps',
      'device-write-iops',
      'dns',
      'dns-option',
      'dns-search',
      'domainname',
      'entrypoint',
      'env',
      'env-file',
      'expose',
      'gpus',
      'group-add',
      'health-cmd',
      'health-interval',
      'health-retries',
      'health-start-interval',
      'health-start-period',
      'health-timeout',
      'hostname',
      'ip',
      'ip6',
      'ipc',
      'isolation',
      'label',
      'label-file',
      'link',
      'link-local-ip',
      'log-driver',
      'log-opt',
      'mac-address',
      'memory',
      'memory-reservation',
      'memory-swap',
      'memory-swappiness',
      'mount',
      'name',
      'network',
      'network-alias',
      'oom-score-adj',
      'pid',
      'pids-limit',
      'platform',
      'publish',
      'pull',
      'restart',
      'runtime',
      'security-opt',
      'shm-size',
      'stop-signal',
      'stop-timeout',
      'storage-opt',
      'sysctl',
      'tmpfs',
      'ulimit',
      'umask',
      'user',
      'userns',
      'uts',
      'volume',
      'volume-driver',
      'volumes-from',
      'workdir',
    ),
  ],
  permute: false,
};
// `docker compose`'s own options before its subcommand (`docker compose --help`, Compose
// 5.6), with the hidden --verbose and -v.
const COMPOSE: Grammar = {
  short: 'vf:p:',
  long: [
    ...switches(
      'all-resources',
      'compatibility',
      'dry-run',
      'help',
      'verbose',
      'version',
    ),
    ...values(
      'ansi',
      'env-file',
      'file',
      'parallel',
      'profile',
      'progress',
      'project-directory',
      'project-name',
    ),
  ],
  permute: false,
};
// The options of `docker compose exec` and `docker compose run` (their --help, Compose
// 5.6), with exec's hidden -i and -t; -T is also spelled --no-TTY.
const COMPOSE_COMMANDS = new Map<string, Grammar>([
  [
    'exec',
    {
      short: 'ditTe:u:w:',
      long: [
        ...switches(
          'detach',
          'dry-run',
          'help',
          'interactive',
          'no-TTY',
          'no-tty',
          'privileged',
          'tty',
        ),
        ...values('env', 'index', 'user', 'workdir'),
      ],
      permute: false,
    },
  ],
  [
    'run',
    {
      short: 'diqtPTe:l:p:u:v:w:',
      long: [
        ...switches(
          'build',
          'detach',
          'dry-run',
          'help',
          'interactive',
          'no-TTY',
          'no-deps',
          'no-tty',
          'quiet',
          'quiet-build',
          'quiet-pull',
          'remove-orphans',
          'rm',
          'service-ports',
          'tty',
          'use-aliases',
        ),
        ...values(
          'cap-add',
          'cap-drop',
          'entrypoint',
          'env',
          'env-from-file',
          'label',
          'name',
          'publish',
          'pull',
          'user',
          'volume',
          'workdir',
        ),
      ],
      permute: false,
    },
  ],
]);

// What `docker [container] run|exec … <image|container> [command]`, or `docker compose
// exec|run … <service> [command]` (also `docker-compose`), starts from the words at `at`
// on: exec runs them as a program with no shell ("The command must be an executable",
// docs.docker.com docker container exec); run passes them to the image's ENTRYPOINT, or
// with none runs them in place of its CMD, and with no words runs the image's CMD
// (docs.docker.com "Dockerfile reference", ENTRYPOINT and CMD), all of which the walk
// cannot read; run --entrypoint runs the program it names with them, and its CMD with
// no words (docs.docker.com docker container run --entrypoint: it "clears out any default
// command"). Or an option docker's synopsis does not have, a word the shell may make none or
// several of (see shifting), or one whose value the walk does not know where an option or a
// subcommand may stand, after which the walk cannot tell the subcommand or the image from a
// value; or null when the words are no such call.
export type DockerStart =
  | { readonly kind: 'exec'; readonly at: number }
  | { readonly kind: 'image'; readonly at: number }
  | {
      readonly kind: 'entrypoint';
      readonly entrypoint: Option;
      readonly at: number;
    }
  | { readonly kind: 'unknown-option'; readonly option: string };

export function dockerCommand(words: readonly Lexeme[]): DockerStart | null {
  const compose = baseName(words[0]?.written ?? '') === 'docker-compose';
  let i = 1;
  if (!compose) {
    const global = meant(DOCKER_GLOBAL, words, 1, 'once');
    if (global.kind === 'unknown-option') return global;
    if (global.kind !== 'options') return null;
    i = global.at;
  }
  let grammar: Grammar | undefined = DOCKER_RUN;
  if (compose || words[i]?.written === 'compose') {
    const end = readOptions(COMPOSE, words, compose ? i : i + 1);
    if (end.kind === 'unknown-option') return end;
    i = end.at;
    grammar = COMPOSE_COMMANDS.get(words[i]?.written ?? '');
  } else {
    if (words[i]?.written === 'container') i += 1;
    const verb = words[i]?.written;
    if (verb !== 'run' && verb !== 'exec') grammar = undefined;
  }
  if (grammar === undefined) {
    const subcommand = words[i];
    return subcommand?.value === null
      ? { kind: 'unknown-option', option: subcommand.written }
      : shifting(words.slice(1, i + 1), 'once');
  }
  const end = readOptions(grammar, words, i + 1);
  if (end.kind === 'unknown-option') return end;
  const unread = unreadOption(words, end);
  if (unread !== null) return unread;
  const at = end.at + 1;
  const shifted = shifting(words.slice(1, at), 'once');
  if (shifted !== null) return shifted;
  if (words[i]?.written === 'exec')
    return at < words.length ? { kind: 'exec', at } : null;
  if (end.at >= words.length) return null;
  const entrypoint = end.options.findLast(
    ({ name }) => name === '--entrypoint',
  );
  return entrypoint === undefined
    ? { kind: 'image', at }
    : { kind: 'entrypoint', entrypoint, at };
}
