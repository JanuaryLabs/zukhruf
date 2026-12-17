// The variables a shell maintains (ADR 0010): each with what the shell does to it as it
// starts, at a write, at cd, and in the environment of each command it runs. Every
// operation on such a name reads its row here.
import type { ShellVariant } from './shell-variant.ts';
import type { OnPaths } from './variables.ts';

// What a shell does, as it starts, with a variable it maintains (see startVariable in
// scope.ts): `kept`, it takes the value its environment gives and its own where that gives
// none; `own`, it sets its own value and keeps it exported where its environment gave one;
// `dynamic`, it sets its own value, which it computes as a word reads it, keeps it exported
// where its environment gave one, and passes it only to a command it runs without a fork
// once a word read it (bash's RANDOM: `: $RANDOM; env` prints the value read,
// `: $RANDOM; env; :` and `: $RANDOM; env | cat` none), so it may be exported or not;
// `dropped`, it sets its own value and drops it from the environment, so it is exported
// only as `export NAME` exports it; `unset`, it unsets the variable and drops it from the
// environment; `exported`, it sets its own value and exports it whatever its environment
// gives (see startExports in scope.ts); `given`, it starts with what its environment
// gives, as any variable. Probed in a root with an empty /etc under `env -i NAME=5`, each
// shell printing `$NAME` and `env` (bash 5.3.9, sh as bash, dash 0.5.13, zsh 5.9.1 -f).
export type StartRule =
  'kept' | 'own' | 'dynamic' | 'dropped' | 'unset' | 'exported' | 'given';

// What a write stores: the written text (`stored`), or a value the shell gives in its
// place (`replaced`): one it computes as a word reads it (bash's RANDOM, SECONDS and
// LINENO, variables.c init_dynamic_variables and the assign_* functions), one whose write
// it ignores (bash's BASHPID and EPOCHSECONDS, null_assign) or refuses (bash's readonly
// PPID, UID and BASH_VERSINFO; zsh's PM_READONLY specials, Src/params.c special_params),
// or one it sets again after each command (`_`). Probed: `export RANDOM=7; env; :` passes
// a new random number, `export UID=7` passes the user's id, zsh `export PPID=7` fails as
// read-only.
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

export interface Maintained {
  readonly start: StartRule;
  readonly written: Written;
  readonly passed: Passed;
  readonly moved: Moved;
}

// The variables one shell maintains, each with its row.
export type MaintainedVariables = ReadonlyMap<string, Maintained>;

const START_RULES = [
  'kept',
  'own',
  'dynamic',
  'dropped',
  'unset',
  'exported',
  'given',
] as const satisfies readonly StartRule[];

type ByValue<T extends string> = Readonly<
  Partial<Record<T, readonly string[]>>
>;

// The rows of one shell: each name by its StartRule, and the names whose other facts are
// not the plain `stored`, `scope` and `kept`. A fact of a name with no StartRule throws.
function maintained(
  starts: ByValue<StartRule>,
  facts: {
    readonly replaced?: readonly string[];
    readonly passed?: ByValue<Exclude<Passed, 'scope'>>;
    readonly moved?: ByValue<Exclude<Moved, 'kept'>>;
  },
): MaintainedVariables {
  const rows = new Map<string, Maintained>();
  for (const start of START_RULES)
    for (const name of starts[start] ?? [])
      rows.set(name, {
        start,
        written: 'stored',
        passed: 'scope',
        moved: 'kept',
      });
  const change = (name: string, fact: Partial<Maintained>) => {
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
  return rows;
}

// The variables each shell maintains, besides IFS, POSIXLY_CORRECT and bash's SHELLOPTS
// and BASHOPTS, which startScope and environment.ts give on their own: under `env -i` in a
// root with an empty /etc, bash 5.3.9's `compgen -v` less its `compgen -e` (sh as bash
// too), dash 0.5.13's `set`, and zsh 5.9.1 -f's parameters that are not exported, less
// argv (the positional parameters), `options` (ADR 0011) and the hidden ones of
// zsh/parameter, and the ones each exports as it starts. bash's own values are its build,
// its process, the time and its counters; it drops PPID and BASH_VERSINFO, and unsets PS1
// and PS2, which only an interactive shell sets.
const BASH_STARTS = {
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
  own: [
    'BASH',
    'BASH_EXECUTION_STRING',
    'BASH_VERSION',
    'EPOCHREALTIME',
    'EPOCHSECONDS',
    'LINENO',
    'OPTERR',
    'OPTIND',
    'SECONDS',
  ],
  dynamic: [
    'BASHPID',
    'BASH_ARGV0',
    'BASH_COMMAND',
    'BASH_MONOSECONDS',
    'BASH_SUBSHELL',
    'COMP_WORDBREAKS',
    'HISTCMD',
    'RANDOM',
    'SRANDOM',
  ],
  dropped: ['BASH_VERSINFO', 'PPID'],
  unset: ['PS1', 'PS2'],
  // bash starts with OLDPWD exported, unset where its environment gives none (variables.c
  // initialize_shell_variables binds it with att_exported and att_invisible).
  exported: ['PWD', 'SHLVL', 'OLDPWD'],
} as const;

// bash's readonly variables (UID and EUID where its environment gave none), and those whose
// value it computes, ignores a write to, or sets again (variables.c, probed).
const BASH_REPLACED = [
  'BASHPID',
  'BASH_COMMAND',
  'BASH_MONOSECONDS',
  'BASH_VERSINFO',
  'EPOCHREALTIME',
  'EPOCHSECONDS',
  'EUID',
  'GROUPS',
  'HISTCMD',
  'LINENO',
  'PPID',
  'RANDOM',
  'SECONDS',
  'SRANDOM',
  'UID',
  '_',
];

const BASH = maintained(BASH_STARTS, {
  replaced: BASH_REPLACED,
  passed: { 'forked-program': ['_'], level: ['SHLVL'] },
});

// dash keeps `_` and SHLVL as any variable, and exports PWD as it starts and PWD and
// OLDPWD at each cd (var.c, cd.c setpwd).
const DASH = maintained(
  {
    kept: ['LINENO', 'PATH', 'PS1', 'PS2', 'PS4'],
    own: ['OPTIND', 'PPID'],
    exported: ['PWD'],
    given: ['OLDPWD'],
  },
  { moved: { exported: ['PWD', 'OLDPWD'] } },
);

// zsh gives the shell variable its own value for the names under `own` and keeps the
// variable exported where its environment gave one; for most of them (UID, PPID, RANDOM,
// HISTCHARS and the others not of its build) it passes the text its environment gave on to
// the commands it starts, which the walk gives as unknown, not as that text. It exports
// PWD, OLDPWD, SHLVL and `_` as it starts, and HOME and LOGNAME where its environment
// gives none.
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
    own: [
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
    exported: ['PWD', 'OLDPWD', 'SHLVL', '_', 'HOME', 'LOGNAME'],
  },
  {
    // PM_READONLY (ARGC, HISTCMD, LINENO, PPID, TTYIDLE, ZSH_EVAL_CONTEXT, ZSH_SUBSHELL,
    // `_`), and those whose setter computes or refuses (RANDOM and SECONDS seed; UID,
    // EUID, GID, EGID and USERNAME change the user, which fails for one not root). Probed:
    // `export LINENO=7` fails as read-only; `export USERNAME=7` passes the user's name.
    replaced: [
      'ARGC',
      'EGID',
      'EUID',
      'GID',
      'HISTCMD',
      'LINENO',
      'PPID',
      'RANDOM',
      'SECONDS',
      'TTYIDLE',
      'UID',
      'USERNAME',
      'ZSH_EVAL_CONTEXT',
      'ZSH_SUBSHELL',
      '_',
    ],
    passed: { program: ['_'], level: ['SHLVL'] },
    moved: { exported: ['PWD', 'OLDPWD'] },
  },
);

// The shells each variant may be: sh is dash or bash in POSIX mode, so each fact of sh is
// the join of the two. bash in POSIX mode also drops its dynamic variables but
// COMP_WORDBREAKS from the environment, even once a word read them; dash keeps each as
// its environment gives it, so the join of bash's `dynamic` and dash's is that of a drop
// and dash's: own value, exported on some paths where the environment gives it.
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
  MAINTAINED[variant].some((rows) => rows.get(name)?.written === 'replaced');

// Where cd, pushd or popd export `name` when it moves: on every path where each shell the
// variant may be exports it, on some where only some do, else as it was (undefined).
export function movedExport(
  variant: ShellVariant,
  name: string,
): OnPaths | undefined {
  const shells = MAINTAINED[variant];
  const exports = shells.filter(
    (rows) => rows.get(name)?.moved === 'exported',
  ).length;
  if (exports === 0) return undefined;
  return exports === shells.length ? 'all' : 'some';
}
