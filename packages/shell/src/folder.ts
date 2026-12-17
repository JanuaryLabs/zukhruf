// What cd, pushd and popd do to this shell's folder, PWD and OLDPWD: POSIX.1-2024 `cd`
// (XCU, DESCRIPTION steps 1 to 10) and each variant's own rules, from bash 5.3's
// builtins/cd.def and pushd.def, and zsh 5.9.1's Src/builtin.c (bin_cd, cd_get_dest,
// cd_do_chdir). sh may be bash in POSIX mode or dash 0.5.13 (src/cd.c), so a builtin of
// the 'posix' variant gives the join of the two: where bash fails and dash moves, the
// builtin moves, as a move already holds the path where it fails. Each was checked against
// the shells (see shell-line.test.ts). What only the file system can tell (where a CDPATH
// entry leads, a symlink under -P, the stack of pushd) leaves the folder unknown.
import { isAbsolute, resolve } from 'node:path/posix';

import {
  type OptionState,
  type ShellOptions,
  cdableVars,
  chases,
  isBashOptions,
} from './options.ts';
import type { Variables } from './variables.ts';

// `stays`: the builtin leaves the folder, PWD and OLDPWD as they are, whether it fails or
// not (`cd ""` in bash, `pushd -n`). `moves`: it fails and stays, or it goes to `folder`
// and sets PWD to `pwd` and OLDPWD to `oldpwd`, each null where the walk does not know it.
export type FolderChange =
  | { readonly kind: 'stays' }
  | {
      readonly kind: 'moves';
      readonly folder: string | null;
      readonly pwd: string | null;
      readonly oldpwd: string | null;
    };

// The shell a builtin runs in: its folder, its variables with the command's own
// assignments (`HOME=/x cd`), which the builtin reads, and its options (see options.ts).
export interface FolderShell {
  readonly cwd: string | null;
  readonly variables: Variables;
  readonly options: ShellOptions;
}

// The words of a command after its name, each null where the walk does not know it.
type Words = readonly (string | null)[];

// What a builtin that changes the folder does: cd, pushd or popd.
export type FolderCommand = (shell: FolderShell, words: Words) => FolderChange;

const STAYS: FolderChange = { kind: 'stays' };

// The folder the shell names its own (bash's the_current_working_directory, zsh's pwd,
// dash's curdir) where the walk knows it: the folder, while PWD holds its path on every
// path. A shell starts with the environment's PWD where that names its folder through a
// symlink, and an assignment to PWD hides it from the walk.
function logical({ cwd, variables }: FolderShell): string | null {
  const { set } = variables.get('PWD');
  return cwd !== null && set?.paths === 'all' && set.text === cwd ? cwd : null;
}

// What a builtin that moves writes to OLDPWD: bash the value PWD holds, zsh and dash their
// own folder, so sh (bash or dash) the folder where the two agree. mksh was not probed.
function oldFolder(shell: FolderShell): string | null {
  const { variant } = shell.options;
  if (variant === 'zsh' || variant === 'posix') return logical(shell);
  if (variant === 'mksh') return null;
  const { set } = shell.variables.get('PWD');
  return set?.paths === 'all' ? set.text : null;
}

const unknownMove = (shell: FolderShell): FolderChange => ({
  kind: 'moves',
  folder: null,
  pwd: null,
  oldpwd: oldFolder(shell),
});

// Whether a search path may hold an entry: a variable some path sets to a text that is
// not empty, or to elements, or one the walk does not know.
function mayHold(variables: Variables, name: string): boolean {
  const { set } = variables.get(name);
  if (set === undefined) return variables.unlisted !== 'unset';
  if (set.elements !== undefined)
    return set.elements === null || set.elements.length > 0;
  return set.text !== '';
}

// POSIX step 5: a CDPATH that may be set to a non-empty value may send a relative operand
// to a folder of its list, which only the file system tells; zsh's cdpath array is tied
// to CDPATH and sets the same list (zshparam(1)). Where the operand names no folder,
// cdable_vars may send it where the variable of its name says (bash's cd.def reads the
// whole operand as the name, zsh's cd_able_vars its first part as `~name`).
function mayLookElsewhere(shell: FolderShell): boolean {
  if (cdableVars(shell.options) !== false) return true;
  return (
    mayHold(shell.variables, 'CDPATH') ||
    (shell.options.variant === 'zsh' && mayHold(shell.variables, 'cdpath'))
  );
}

// How cd resolves a path: `links`, whether PWD comes from the links on disk; `dots`,
// whether a `..` goes by them.
interface Resolving {
  readonly links: OptionState;
  readonly dots: OptionState;
}

// The options each variant's cd reads before its operands: bash's getopt "eLP@" (`-@`
// fails where the system has no extended attributes, as on Linux and macOS), zsh's qsLP,
// mksh's LP. `fails`, a word bash refuses; `unknown`, a word whose value the walk does
// not know. In bash the last of -L and -P wins; in zsh -P wins wherever it stands, and -L
// keeps the links whatever chase_links says but leaves chase_dots on (zsh 5.9.1).
function cdOptions(
  shell: FolderShell,
  words: Words,
): (Resolving & { readonly operands: Words }) | 'fails' | 'unknown' {
  const { variant } = shell.options;
  let letters: RegExp | null = null;
  if (variant === 'zsh') letters = /^-[qsLP]+$/;
  else if (variant === 'mksh') letters = /^-[LP]+$/;
  const chased = chases(shell.options);
  let physical: OptionState = chased.links;
  let flag: 'P' | 'L' | undefined;
  const read = (): Resolving => {
    if (shell.options.variant !== 'zsh')
      return { links: physical, dots: physical };
    if (flag === 'P') return { links: true, dots: true };
    if (flag === 'L') return { links: false, dots: shell.options.chaseDots };
    return chased;
  };
  for (const [at, word] of words.entries()) {
    if (word === null) return 'unknown';
    if (word === '--') return { ...read(), operands: words.slice(at + 1) };
    if (!/^-./.test(word)) return { ...read(), operands: words.slice(at) };
    if (letters !== null && !letters.test(word))
      return { ...read(), operands: words.slice(at) };
    for (const letter of word.slice(1)) {
      if (letter === 'P') {
        physical = true;
        flag = 'P';
      } else if (letter === 'L') {
        physical = false;
        if (flag === undefined) flag = 'L';
      } else if (letters === null && letter !== 'e') return 'fails';
    }
  }
  return { ...read(), operands: [] };
}

// The folder `cd` with `words` (its words after its name) goes to.
export function cd(shell: FolderShell, words: Words): FolderChange {
  const read = cdOptions(shell, words);
  if (read === 'fails') return STAYS;
  if (read === 'unknown') return unknownMove(shell);
  const { operands } = read;
  const { variant } = shell.options;
  // bash refuses more than one operand, and dash goes to the first; zsh and mksh replace
  // the first in PWD with the second (`cd old new`) and refuse more than two.
  if (variant === 'bash' && operands.length > 1) return STAYS;
  if (!isBashOptions(shell.options)) {
    if (operands.length > 2) return STAYS;
    if (operands.length === 2) return unknownMove(shell);
  }
  const [operand] = operands;
  if (operand === undefined) return home(shell, read);
  if (operand === null || operand === '-' || /^[+-]\d+$/.test(operand))
    return unknownMove(shell);
  // bash refuses `cd ""` and stays; dash and zsh go to the folder they are in.
  if (operand === '') return variant === 'bash' ? STAYS : to(shell, '.', read);
  return to(shell, operand, read);
}

// A cd with no operand goes to HOME (POSIX step 1). With HOME unset, bash fails and zsh
// stays where it is; HOME empty is the folder the shell is in.
function home(shell: FolderShell, resolving: Resolving): FolderChange {
  const { set } = shell.variables.get('HOME');
  if (set === undefined && shell.variables.unlisted === 'unset')
    return shell.options.variant === 'mksh' ? unknownMove(shell) : STAYS;
  if (set?.paths !== 'all' || set.text === null) return unknownMove(shell);
  return to(shell, set.text === '' ? '.' : set.text, resolving);
}

// POSIX steps 5 to 10 for the directory `operand`: CDPATH, the path from the folder, and
// with -L the `..` taken off by the text (step 8), with -P by the links on disk. Where
// the path the text gives does not exist, bash and zsh go to the operand by the links on
// disk (cd.def's "try what we were passed, verbatim"): `cd l/../x` in l, a link to a/b,
// goes to a/x where no ./x is. Only a part after a `..` can be missing from the text's
// path, since every folder the text keeps exists where its `..` was checked, so such an
// operand gives an unknown move. A state of null may be either. POSIX leaves a path that
// starts with exactly two slashes to the system: bash and dash keep `//` in PWD, zsh
// does not (probed).
function to(
  shell: FolderShell,
  operand: string,
  { links, dots }: Resolving,
): FolderChange {
  const absolute = isAbsolute(operand);
  const parts = operand.split('/');
  const [first] = parts;
  if (!absolute && first !== '.' && first !== '..' && mayLookElsewhere(shell))
    return unknownMove(shell);
  const at = parts.indexOf('..');
  const dotDot = at !== -1;
  if (dots !== false && dotDot) return unknownMove(shell);
  if (
    dotDot &&
    parts.slice(at).some((part) => part !== '..' && part !== '.' && part !== '')
  )
    return unknownMove(shell);
  // A path with no `..` names one folder whatever links it holds, so the folder the shell
  // is in serves as its base; a `..` takes off the text of the shell's own path.
  let base = shell.cwd;
  if (absolute) base = '/';
  else if (dotDot) base = logical(shell);
  if (base === null) return unknownMove(shell);
  const folder = resolve(base, operand);
  const named = absolute || dotDot || logical(shell) !== null;
  const { variant } = shell.options;
  let text: string | null = folder;
  if (/^\/\/(?!\/)/.test(operand) && variant !== 'zsh')
    text = variant === 'mksh' ? null : `/${folder}`;
  return {
    kind: 'moves',
    folder,
    pwd: links !== false || !named ? null : text,
    oldpwd: oldFolder(shell),
  };
}

// bash's pushd: -n keeps the folder; +N and -N turn the stack, and no operand swaps its
// top two, which the walk does not hold; a directory is a cd to it. Its options end at
// `--` or at the first word that is no option. zsh's pushd reads cd's options and
// operands, and with none goes where the stack or HOME says.
export function pushd(shell: FolderShell, words: Words): FolderChange {
  const { variant } = shell.options;
  if (variant === 'zsh') {
    const read = cdOptions(shell, words);
    return typeof read !== 'string' && read.operands.length === 1
      ? cd(shell, words)
      : unknownMove(shell);
  }
  if (variant === 'mksh' || words.includes(null)) return unknownMove(shell);
  const end = words.findIndex((word) => word === '--' || !/^-./.test(word!));
  const flags = end === -1 ? words : words.slice(0, end);
  if (flags.includes('-n')) return STAYS;
  const operands =
    end === -1 ? [] : words.slice(words[end] === '--' ? end + 1 : end);
  const [operand] = operands;
  return operands.length === 1 &&
    typeof operand === 'string' &&
    (words[end] === '--' || !/^[+-]/.test(operand))
    ? cd(shell, ['--', operand])
    : unknownMove(shell);
}

// popd goes to the folder the stack holds next, which the walk does not know, or fails
// on an empty stack; bash's -n keeps the folder.
export function popd(shell: FolderShell, words: Words): FolderChange {
  return isBashOptions(shell.options) && words.includes('-n')
    ? STAYS
    : unknownMove(shell);
}
