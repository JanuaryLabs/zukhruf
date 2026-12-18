// The variables a shell maintains (ADR 0010): each with what the shell does to it as it
// starts, at a write, at cd, and in the environment of each command it runs. Every
// operation on such a name reads its row here.
import type { ShellVariant } from './shell-variant.ts';
import type { OnPaths } from './variables.ts';

// What a shell does, as it starts, with a variable it maintains whose facts the walk
// tracks (see startVariable in scope.ts): `kept`, it takes the value its environment gives
// and its own where that gives none; `exported`, it sets its own value and exports it
// whatever its environment gives (see startExports in scope.ts); `given`, it starts with
// what its environment gives, as any variable. Probed in a root with an empty /etc under
// `env -i NAME=5`, each shell printing `$NAME` and `env` (bash 5.3.9, sh as bash, dash
// 0.5.13, zsh 5.9.1 -f).
export type StartRule = 'kept' | 'exported' | 'given';

// What a write stores: the written text (`stored`), or a value the shell gives in its
// place (`replaced`): one it refuses to change (bash's readonly UID and EUID, and GROUPS,
// whose write it ignores; variables.c) or sets again after each command (`_`). Probed:
// `export UID=7` passes the user's id.
type Written = 'stored' | 'replaced';

// What a command the shell runs gets of the variable: what the scope gives (`scope`); the
// path of the program, whatever the scope holds (`program`: zsh puts `_` into the
// environment of each command, `exec` too, Src/exec.c execute's addenv of `_`), or the same
// but under `exec`, which passes what the scope holds (`forked-program`: bash's `_`,
// execute_cmd.c put_command_name_into_env, which exec.def does not call; probed: `env -i
// bash -c 'exec env'` prints no `_`, `_=x exec env` prints `_=x`); or, for a command it
// runs without a fork, the last of `-c` or of a subshell, or `exec`, its own value less
// one, exported again (`level`: SHLVL, bash variables.c adjust_shell_level(-1) from
// execute_cmd.c and exec.def, zsh Src/exec.c execute's `--shlvl` and addenv). Probed:
// `unset _; env; :` and `unset SHLVL; env` pass `_` and SHLVL=0 in bash, zsh and sh as
// bash.
export type Passed = 'scope' | 'program' | 'forked-program' | 'level';

// What cd, pushd and popd, which write PWD and OLDPWD in every shell (see changeFolder in
// walk.ts), do to the variable's export: keep it as it was (`kept`: bash, builtins/cd.def
// bindpwd), or export it, even after `unset` or `typeset +x` (`exported`: zsh Src/builtin.c
// set_pwd_env adds PWD and OLDPWD to the environment, dash cd.c setpwd writes both with
// VEXPORT). Probed: zsh `unset PWD; cd /a && env` passes PWD=/a and OLDPWD=/start.
type Moved = 'kept' | 'exported';

export interface Tracked {
  readonly start: StartRule;
  readonly written: Written;
  readonly passed: Passed;
  readonly moved: Moved;
}

// A variable the shell sets to a value of its own whose facts the walk does not track
// (its build, its process, the time, its counters, its prompts): set to a value the walk
// does not know, exported only where its environment gave it and then maybe, and unknown
// after a write.
interface Untracked {
  readonly start: 'unknown';
}

export type Maintained = Tracked | Untracked;

const UNTRACKED: Untracked = { start: 'unknown' };

// The variables one shell maintains, each with its row.
export type MaintainedVariables = ReadonlyMap<string, Maintained>;

// The row of `name` whose facts the walk tracks, if `rows` has one.
export function tracked(
  rows: MaintainedVariables,
  name: string,
): Tracked | undefined {
  const row = rows.get(name);
  return row?.start === 'unknown' ? undefined : row;
}

const START_RULES = [
  'kept',
  'exported',
  'given',
] as const satisfies readonly StartRule[];

type ByValue<T extends string> = Readonly<
  Partial<Record<T, readonly string[]>>
>;

// The rows of one shell: each tracked name by its StartRule, the names it does not track,
// and the tracked names whose other facts are not the plain `stored`, `scope` and `kept`.
// A fact of a name with no StartRule throws.
function maintained(
  starts: ByValue<StartRule>,
  untracked: readonly string[],
  facts: {
    readonly replaced?: readonly string[];
    readonly passed?: ByValue<Exclude<Passed, 'scope'>>;
    readonly moved?: ByValue<Exclude<Moved, 'kept'>>;
  },
): MaintainedVariables {
  const rows = new Map<string, Tracked>();
  for (const start of START_RULES)
    for (const name of starts[start] ?? [])
      rows.set(name, {
        start,
        written: 'stored',
        passed: 'scope',
        moved: 'kept',
      });
  const change = (name: string, fact: Partial<Tracked>) => {
    const row = rows.get(name);
    if (row === undefined) throw new Error(`${name} has no StartRule`);
    rows.set(name, { ...row, ...fact });
  };
  for (const name of facts.replaced ?? [])
    change(name, { written: 'replaced' });
  for (const passed of ['program', 'forked-program', 'level'] as const)
    for (const name of facts.passed?.[passed] ?? []) change(name, { passed });
  for (const name of facts.moved?.exported ?? [])
    change(name, { moved: 'exported' });
  return new Map([
    ...untracked.map((name): [string, Maintained] => [name, UNTRACKED]),
    ...rows,
  ]);
}

// The variables each shell maintains, besides IFS, POSIXLY_CORRECT and bash's SHELLOPTS
// and BASHOPTS, which startScope and environment.ts give on their own: under `env -i` in a
// root with an empty /etc, bash 5.3.9's `compgen -v` less its `compgen -e` (sh as bash
// too), dash 0.5.13's `set`, and zsh 5.9.1 -f's parameters that are not exported, less
// argv (the positional parameters), `options` (ADR 0011) and the hidden ones of
// zsh/parameter, and the ones each exports as it starts. The walk tracks the facts of those
// each shell takes from its environment or exports as it starts, which hold the program
// lookup (PATH), the folder (PWD, OLDPWD, zsh's CDPATH) and `~` (zsh's HOME), and not of
// those whose value is the shell's own: its build, its process, the time, its counters and
// its prompts (ADR 0010, amendment of 2026-12-18).
const BASH = maintained(
  {
    kept: [
      'BASH_ALIASES',
      'BASH_ARGC',
      'BASH_ARGV',
      'BASH_CMDS',
      'BASH_LINENO',
      'BASH_LOADABLES_PATH',
      'BASH_SOURCE',
      'DIRSTACK',
      'EUID',
      'GROUPS',
      'HOSTNAME',
      'HOSTTYPE',
      'MACHTYPE',
      'OSTYPE',
      'PATH',
      'PS4',
      'SHELL',
      'TERM',
      'UID',
      // bash's `_` is its own path where its environment gives none, and exported only as
      // given: each command it runs gets the program's path (see Passed), `exec` the
      // exported `_` (probed: `env -i _=/g bash -c 'exec env'` prints `_=/g`, `env -i bash
      // -c 'exec env'` none).
      '_',
    ],
    // bash starts with OLDPWD exported, unset where its environment gives none (variables.c
    // initialize_shell_variables binds it with att_exported and att_invisible).
    exported: ['PWD', 'SHLVL', 'OLDPWD'],
  },
  [
    'BASH',
    'BASHPID',
    'BASH_ARGV0',
    'BASH_COMMAND',
    'BASH_EXECUTION_STRING',
    'BASH_MONOSECONDS',
    'BASH_SUBSHELL',
    'BASH_VERSINFO',
    'BASH_VERSION',
    'COMP_WORDBREAKS',
    'EPOCHREALTIME',
    'EPOCHSECONDS',
    'HISTCMD',
    'LINENO',
    'OPTERR',
    'OPTIND',
    'PPID',
    'PS1',
    'PS2',
    'RANDOM',
    'SECONDS',
    'SRANDOM',
  ],
  {
    replaced: ['EUID', 'GROUPS', 'UID', '_'],
    passed: { 'forked-program': ['_'], level: ['SHLVL'] },
  },
);

// dash keeps `_` and SHLVL as any variable, and exports PWD as it starts and PWD and
// OLDPWD at each cd (var.c, cd.c setpwd).
const DASH = maintained(
  {
    kept: ['LINENO', 'PATH', 'PS1', 'PS2', 'PS4'],
    exported: ['PWD'],
    given: ['OLDPWD'],
  },
  ['OPTIND', 'PPID'],
  { moved: { exported: ['PWD', 'OLDPWD'] } },
);

// zsh exports PWD, OLDPWD, SHLVL and `_` as it starts, and HOME and LOGNAME where its
// environment gives none.
const ZSH = maintained(
  {
    kept: [
      'CDPATH',
      'COLUMNS',
      'FIGNORE',
      'FPATH',
      'FUNCNEST',
      'HISTSIZE',
      'HOST',
      'KEYTIMEOUT',
      'LINES',
      'LISTMAX',
      'MAILCHECK',
      'MAILPATH',
      'MANPATH',
      'NULLCMD',
      'OPTARG',
      'PATH',
      'PROMPT',
      'PROMPT2',
      'PROMPT3',
      'PROMPT4',
      'PS1',
      'PS2',
      'PS3',
      'PS4',
      'PSVAR',
      'READNULLCMD',
      'SAVEHIST',
      'SPROMPT',
      'TIMEFMT',
      'TMPPREFIX',
      'WATCH',
      'WORDCHARS',
      'cdpath',
      'fignore',
      'fpath',
      'histchars',
      'mailpath',
      'manpath',
      'module_path',
      'path',
      'pipestatus',
      'prompt',
      'psvar',
      'signals',
      'status',
      'watch',
      'zsh_eval_context',
    ],
    exported: ['PWD', 'OLDPWD', 'SHLVL', '_', 'HOME', 'LOGNAME'],
  },
  [
    'ARGC',
    'CPUTYPE',
    'EGID',
    'EUID',
    'GID',
    'HISTCHARS',
    'HISTCMD',
    'KEYBOARD_HACK',
    'LINENO',
    'MACHTYPE',
    'MODULE_PATH',
    'OPTIND',
    'OSTYPE',
    'PPID',
    'RANDOM',
    'SECONDS',
    'TRY_BLOCK_ERROR',
    'TRY_BLOCK_INTERRUPT',
    'TTY',
    'TTYIDLE',
    'UID',
    'USERNAME',
    'VENDOR',
    'ZSH_ARGZERO',
    'ZSH_EVAL_CONTEXT',
    'ZSH_EXECUTION_STRING',
    'ZSH_NAME',
    'ZSH_PATCHLEVEL',
    'ZSH_SUBSHELL',
    'ZSH_VERSION',
  ],
  {
    // `_` is PM_READONLY (Src/params.c special_params).
    replaced: ['_'],
    passed: { program: ['_'], level: ['SHLVL'] },
    moved: { exported: ['PWD', 'OLDPWD'] },
  },
);

// The shells each variant may be: sh is dash or bash in POSIX mode, so each fact of sh is
// the join of the two.
export const MAINTAINED: Readonly<
  Record<ShellVariant, readonly MaintainedVariables[]>
> = {
  bash: [BASH],
  posix: [BASH, DASH],
  zsh: [ZSH],
  mksh: [],
};

// Whether a write to `name` may store a value other than the written text, in one of the
// shells `variant` may be.
export const replaced = (variant: ShellVariant, name: string): boolean =>
  MAINTAINED[variant].some((rows) => {
    const row = rows.get(name);
    return (
      row !== undefined &&
      (row.start === 'unknown' || row.written === 'replaced')
    );
  });

// Where cd, pushd or popd export `name` when it moves: on every path where each shell the
// variant may be exports it, on some where only some do, else as it was (undefined).
export function movedExport(
  variant: ShellVariant,
  name: string,
): OnPaths | undefined {
  const shells = MAINTAINED[variant];
  const exports = shells.filter(
    (rows) => tracked(rows, name)?.moved === 'exported',
  ).length;
  if (exports === 0) return undefined;
  return exports === shells.length ? 'all' : 'some';
}
