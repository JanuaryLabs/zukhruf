// What a write does to the variables of the scope: an assignment, a nameref, the integer
// attribute, `set -a`, and a write to a name the walk does not know.
import type { Assign } from 'sh-syntax/sync';

import { MAYBE_UNSET } from './environment.ts';
import { replaced } from './maintained.ts';
import { nth } from './nth.ts';
import {
  type OptionState,
  type ShellOptions,
  isBashOptions,
} from './options.ts';
import type { Scope } from './scope.ts';
import {
  type OnPaths,
  type Setting,
  type Unlisted,
  type Variable,
  type Variables,
  joinVariable,
  weaker,
} from './variables.ts';
import type { Ends, Walker } from './walker.ts';
import { DECIMAL, nodeText, wordValue } from './words.ts';

// The variable that a write to `name` changes: the one a nameref names, past a nameref that
// names another (`declare -n r=x` makes `r=git` write x). Null when the walk does not know
// it: a nameref of unknown target, or a loop of namerefs.
export function target(scope: Scope, name: string): string | null {
  const seen = new Set<string>();
  let at = name;
  for (
    let named = scope.variables.get(at).nameref;
    named !== undefined;
    named = scope.variables.get(at).nameref
  ) {
    if (named === null || seen.has(at)) return null;
    seen.add(at);
    at = named;
  }
  return at;
}

// Writes the text `value` (null when the walk cannot know it) to the variable a write to
// `name` changes, as bash stores it there (see `integerValue`), or forgets every variable
// when the walk does not know which one that is.
export function setVariable(
  scope: Scope,
  name: string,
  value: string | null,
): void {
  storeVariable(scope, name, (variable) =>
    stored(scope, variable, value, () => integerValue(scope, value)),
  );
}

// The value bash stores in `variable` for the text `value`, or for the number `number`
// gives when the variable has the integer attribute: when only some paths gave it the
// attribute, the walk knows the value only where the two agree.
function stored(
  scope: Scope,
  variable: string,
  value: string | null,
  number: () => string | null,
): string | null {
  const { integer } = scope.variables.get(variable);
  if (integer === undefined) return value;
  const evaluated = number();
  return integer === 'all' || evaluated === value ? evaluated : null;
}

// Writes the value `stored` gives for the variable a write to `name` changes: it is then
// set on every path, to that text alone, or to a text the walk does not know where the
// shell replaces what is written (see maintained.ts).
export function storeVariable(
  scope: Scope,
  name: string,
  stored: (variable: string) => string | null,
): void {
  const variable = target(scope, name);
  if (variable === null) {
    forgetAll(scope);
    return;
  }
  const written = stored(variable);
  const text = replaced(scope.options.variant, variable) ? null : written;
  scope.variables.update(variable, (held) => ({
    ...held,
    set: { paths: 'all', text, elements: undefined },
    exported: writtenExport(
      held.exported,
      scope.options.allexport,
      scope.variables.unlisted,
    ),
  }));
}

// Where a variable or function written after `set -a` is exported: on every path where
// `set -a` holds on every path, and on some where the paths disagree (null), unless the
// rest may hold any name (`unlisted`), which already gives one no export took by name.
const writtenExport = (
  exported: OnPaths | undefined,
  allexport: boolean | null,
  unlisted: Unlisted = 'unset',
): OnPaths | undefined =>
  allexport === true
    ? 'all'
    : allexport === null && exported === undefined && unlisted !== 'exported'
      ? 'some'
      : exported;

// Where a function is exported once a word the walk does not know, given to `export -f` or
// `export -nf` (`unexport`), may name it: it may now be exported, or may no longer be.
const anyExport = (
  exported: OnPaths | undefined,
  unexport: boolean,
): OnPaths | undefined =>
  (unexport ? exported !== undefined : exported !== 'all') ? 'some' : exported;

// Where a variable is exported by name once a word the walk does not know, given to
// `export -n` (`unexport`), may name it: one exported on every path may no longer be.
// `export` of such a word exports no variable by name: the rest, which it makes unknown
// (`unlisted`), gives each variable no export took by name.
export const anyUnexport = (
  exported: OnPaths | undefined,
): OnPaths | undefined => exported && 'some';

// `set -a` exports the function `name` written after it (see writtenExport).
export function exportWritten(
  exported: Map<string, OnPaths>,
  name: string,
  allexport: boolean | null,
): void {
  const paths = writtenExport(exported.get(name), allexport);
  if (paths !== undefined) exported.set(name, paths);
}

// A word the walk does not know, given to `export -f` or `export -nf` (`unexport`), may
// name any of the functions `names`.
export function exportAny(
  exported: Map<string, OnPaths>,
  names: Iterable<string>,
  unexport: boolean,
): void {
  for (const name of names) {
    const paths = anyExport(exported.get(name), unexport);
    if (paths !== undefined) exported.set(name, paths);
  }
}

// The variable `variable` with the text `text`, as a write that keeps where it is set and
// its elements gives it (set on every path when no path set it).
export const withText = (
  variable: Variable,
  text: string | null,
): Variable => ({
  ...variable,
  set: {
    paths: variable.set?.paths ?? 'all',
    text,
    elements: variable.set?.elements,
  },
});

// A variable whose value a command sets where the walk cannot know it.
export function forget(scope: Scope, name: string): void {
  setVariable(scope, name, null);
}

// A variable that arithmetic sets to a number the walk does not know: no text is
// evaluated, so the integer attribute changes nothing.
export function forgetNumber(scope: Scope, name: string): void {
  storeVariable(scope, name, () => null);
}

// The array and index of an element that a builtin's word names (`a[i]`), or null.
export function elementName(
  word: string | null,
): { readonly name: string; readonly index: string } | null {
  const element = /^([a-z_]\w*)\[(.*)\]$/is.exec(word ?? '');
  return element === null
    ? null
    : { name: nth(element, 1), index: nth(element, 2) };
}

// How deep `holdsNoWrite` follows a name whose value is another name.
const NAME_DEPTH = 16;

// Whether bash, evaluating `text` as arithmetic, writes no variable. It evaluates the value
// of a variable an expression reads as an expression too (`y='x=5'; (( y ))` sets x), so
// only an empty text, a number, or a name that is unset or whose known value is one of
// these is known to hold no assignment (an unset name reads as 0, or fails under
// `set -u`).
export function holdsNoWrite(scope: Scope, text: string, depth = 0): boolean {
  const value = text.trim();
  if (value === '' || /^(?:0x[\da-f]+|\d+(?:#[\w@]+)?)$/i.test(value))
    return true;
  if (!/^[a-z_]\w*$/i.test(value) || depth === NAME_DEPTH) return false;
  if (scope.variables.surelyUnset(value)) return true;
  const named = scope.variables.value(value) ?? null;
  return named !== null && holdsNoWrite(scope, named, depth + 1);
}

// The value bash stores for the text `value` in a variable with the integer attribute: the
// text evaluated as arithmetic (`declare -i n; n=git` stores git's value, 0 when unset).
// The walk knows it for a decimal integer, or an empty text (0); any other text leaves it
// unknown and, when it may hold an assignment, forgets every variable.
function integerValue(scope: Scope, value: string | null): string | null {
  const text = value?.trim() ?? null;
  if (text === '') return '0';
  if (text !== null && DECIMAL.test(text))
    return BigInt.asIntN(64, BigInt(text)).toString();
  if (text === null || !holdsNoWrite(scope, text)) forgetAll(scope);
  return null;
}

// A write to a variable the walk cannot name: any variable may hold anything after it, one
// the scope holds no fact of too, and under `set -a` (on some paths, where it may hold) any
// may be exported after it, through the rest.
export function forgetAll(scope: Scope): void {
  const { variables } = scope;
  const exports = scope.options.allexport !== false;
  for (const name of variables.names())
    variables.update(name, (variable) => ({
      ...variable,
      set: variable.set && { ...variable.set, text: null, elements: undefined },
    }));
  variables.unlisted = exports ? 'exported' : weaker(variables.unlisted, 'set');
  variables.forgetUnset();
}

// The value a write of `text` stores in `name`: the text as bash stores it there (see
// `integerValue`), or with `+=` that value added to `old`, the one it holds (a sum for an
// integer).
export function writtenValue(
  scope: Scope,
  name: string,
  text: string | null,
  old: string | null | undefined,
  append: boolean,
): string | null {
  const value = !append
    ? text
    : old == null || text === null
      ? null
      : old + text;
  return stored(scope, name, value, () => {
    const number = integerValue(scope, text);
    if (!append) return number;
    const before = integerValue(scope, old ?? null);
    return before === null || number === null
      ? null
      : BigInt.asIntN(64, BigInt(before) + BigInt(number)).toString();
  });
}

// The elements an `a+=(…)` appends to: those of the array `name` holds; none where it is
// unset, which makes an array of the new ones; undefined where the walk does not know.
function appendedTo(
  variables: Variables,
  name: string,
): readonly string[] | undefined {
  const held = variables.get(name).set;
  if (held !== undefined) return held.elements;
  return variables.surelyUnset(name) ? [] : undefined;
}

// How a write of elements treats those the array held: `replace` drops them (`a=(…)`,
// `set -A a …`), `append` adds the new ones after them (`a+=(…)`), and `initial`
// replaces only the first of them (`set +A a …`; zsh 5.9.1, probed:
// `x=(a b c); set +A x z` holds z b c).
export type ElementsWrite = 'replace' | 'append' | 'initial';

// Writes the elements `values` (each null where the walk does not know it) to the array
// that a write to `name` changes, as `how` says; the array is kept only where the walk
// knows every element. `$NAME` reads element 0 of an array, which its text holds; the
// value of one the shell replaces (see maintained.ts) is not known after it.
export function assignElements(
  scope: Scope,
  name: string,
  values: readonly (string | null)[],
  how: ElementsWrite,
): void {
  const variable = target(scope, name);
  if (variable === null) {
    forgetAll(scope);
    return;
  }
  markWritten(scope, variable);
  writeElements(
    scope,
    variable,
    values.map((value) =>
      writtenValue(scope, variable, value, undefined, false),
    ),
    how,
  );
  forgetReplaced(scope, variable);
}

// Writes the elements `stored`, each as the array stores it (see writtenValue).
function writeElements(
  scope: Scope,
  name: string,
  stored: readonly (string | null)[],
  how: ElementsWrite,
): void {
  const { variables } = scope;
  const held = how === 'replace' ? [] : appendedTo(variables, name);
  const elements =
    held !== undefined && stored.every((value) => value !== null)
      ? how === 'append'
        ? [...held, ...stored]
        : [...stored, ...held.slice(stored.length)]
      : undefined;
  variables.update(name, (variable) => {
    const set: Setting =
      how === 'append' && variable.set !== undefined
        ? variable.set
        : { paths: 'all', text: null, elements: undefined };
    return { ...variable, set: { ...set, elements } };
  });
}

// Each write sets the variable, on every path, and `set -a` exports it.
function markWritten(scope: Scope, name: string): void {
  scope.variables.update(name, (variable) => ({
    ...variable,
    set: variable.set && { ...variable.set, paths: 'all' },
    exported: writtenExport(
      variable.exported,
      scope.options.allexport,
      scope.variables.unlisted,
    ),
  }));
}

// The shell replaces the value of some variables (see maintained.ts): the walk does not
// know what one holds after a write.
function forgetReplaced(scope: Scope, name: string): void {
  if (replaced(scope.options.variant, name))
    scope.variables.update(name, (variable) => ({
      ...variable,
      set: variable.set && { ...variable.set, text: null, elements: undefined },
    }));
}

// `NAME=v`, `NAME+=v`, `NAME[i]=v` and `NAME=(…)` write NAME, or the variable a nameref
// NAME names. `$NAME` reads element 0 of an array, which its text holds. The value of one
// the shell replaces (see maintained.ts) is not known after it.
export function assignVariable(
  walker: Walker,
  assign: Assign,
  scope: Scope,
): void {
  if (assign.name === null) return;
  const name = target(scope, assign.name.value);
  if (name === null) {
    forgetAll(scope);
    return;
  }
  markWritten(scope, name);
  writeVariable(walker, assign, scope, name);
  forgetReplaced(scope, name);
}

function writeVariable(
  walker: Walker,
  assign: Assign,
  scope: Scope,
  name: string,
): void {
  const { variables } = scope;
  if (assign.array !== null) {
    // `a=(git reset --hard)`: an element with an index (`[2]=x`) or one the walk does
    // not know is not kept. `a+=(…)` adds elements after the last and keeps element 0.
    writeElements(
      scope,
      name,
      assign.array.elems.map((element) => {
        const value = writtenValue(
          scope,
          name,
          element.value
            ? wordValue(walker.source, element.value, scope, 'element')
            : '',
          undefined,
          false,
        );
        return element.index === null ? value : null;
      }),
      assign.append ? 'append' : 'replace',
    );
    return;
  }
  const text = assign.value
    ? wordValue(walker.source, assign.value, scope, 'assignment')
    : '';
  if (assign.index === null) {
    const value = writtenValue(
      scope,
      name,
      text,
      variables.value(name),
      assign.append,
    );
    variables.update(name, (variable) => ({
      ...variable,
      set: { paths: 'all', text: value, elements: undefined },
    }));
    return;
  }
  // `a[1]=git` writes one element. Only a decimal index is read: bash evaluates any other
  // as arithmetic in an indexed array but takes it as text in an associative one
  // (`a[i]`), and a negative one counts from the end. zsh counts from 1, and indexes the
  // characters of a scalar.
  const written = nodeText(walker.source, assign.index);
  if (scope.options.variant === 'zsh' || !/^(?:0|[1-9]\d*)$/.test(written)) {
    writtenValue(scope, name, text, undefined, false);
    variables.update(name, (variable) => ({
      ...variable,
      set: { paths: 'all', text: null, elements: undefined },
    }));
    return;
  }
  const index = Number(written);
  const elements = variables.get(name).set?.elements;
  const value = writtenValue(
    scope,
    name,
    text,
    elements === undefined
      ? index === 0
        ? variables.value(name)
        : undefined
      : elements[index],
    assign.append,
  );
  variables.update(name, (variable) => {
    const set = index === 0 ? withText(variable, value).set : variable.set;
    if (elements === undefined) return { ...variable, set };
    const kept =
      value === null || index > elements.length
        ? undefined
        : index < elements.length
          ? elements.with(index, value)
          : [...elements, value];
    return { ...variable, set: set && { ...set, elements: kept } };
  });
}

// The variable `name` is exported, on every path.
export function exportVariable(scope: Scope, name: string): void {
  scope.variables.update(name, (variable) => ({
    ...variable,
    exported: 'all',
  }));
}

// How a shell keeps the assignments before a POSIX special builtin, which stay set after
// it in POSIX mode (XCU 2.9.1.2) and hold while it runs: `kept` is true where the shell
// keeps them, null where the walk does not know whether it does. `exported` is true where
// it is bash, which keeps each exported, false where only dash may keep them, which keeps
// each as a plain write leaves it (exported only where it was, or `set -a` exports it),
// and null where it may be either, as sh (probed: `G=1 :; printenv G` passes no G in dash
// and G=1 in sh as bash, `G=1 eval 'printenv G'` the same while eval runs).
export interface KeptPrefix {
  readonly kept: true | null;
  readonly exported: OptionState;
}

// Writes the assignments before a special builtin as the shell keeps them (`keeps`); a
// POSIXLY_CORRECT among them turns bash's POSIX mode on. Gives the function that sets the
// paths out of the builtin as the assignments leave them: where the walk does not know
// whether the shell keeps them, each variable is the join of what it held before and what
// the builtin left.
export function keepPrefix(
  walker: Walker,
  assigns: readonly Assign[],
  keeps: KeptPrefix,
  scope: Scope,
): (ends: Ends) => Ends {
  const held = new Map<string, Variable>();
  for (const assign of assigns) {
    const name = assign.name === null ? null : target(scope, assign.name.value);
    if (name === null) {
      forgetAll(scope);
      continue;
    }
    if (!held.has(name)) held.set(name, scope.variables.get(name));
    assignVariable(walker, assign, scope);
    if (keeps.exported !== false)
      scope.variables.update(name, (variable) => ({
        ...variable,
        exported:
          keeps.exported === true || variable.exported === 'all'
            ? 'all'
            : 'some',
      }));
  }
  const posixly = held.has('POSIXLY_CORRECT');
  if (posixly) posixFollows(scope);
  if (keeps.kept === true) return (ends) => ends;
  return (ends) => {
    for (const at of ends.values()) {
      for (const [name, was] of held)
        at.variables.put(name, joinVariable(was, at.variables.get(name)));
      if (posixly) posixFollows(at);
    }
    return ends;
  };
}

// The variable `name` is no longer exported. Once zsh exported IFS, it passes no IFS on
// where the export is taken back (zsh 5.9.1): whether it passes one is no longer known.
export function unexportVariable(scope: Scope, name: string): void {
  if (
    name === 'IFS' &&
    scope.passedIFS !== undefined &&
    scope.variables.mayExport(name)
  )
    scope.passedIFS = MAYBE_UNSET;
  scope.variables.update(name, (variable) => ({
    ...variable,
    exported: undefined,
  }));
}

// bash's POSIX mode and the variable POSIXLY_CORRECT are one fact, which bash keeps in
// both directions at the place each changes: `set -o posix` sets the variable to y and
// `set +o posix` unsets it (setShellOptions; bash 5.3 general.c posix_initialize), and
// each write or unset of the variable, and each return that gives a `local` one back,
// turns the mode on where it is set and off where it is not (posixFollows; variables.c
// sv_strict_posix; probed: `f() { local POSIXLY_CORRECT=1; }; f` leaves the mode off).
// In sh, dash is in POSIX mode whatever the variable holds.

// Sets the shell's options (see options.ts), and POSIXLY_CORRECT with POSIX mode.
export function setShellOptions(scope: Scope, options: ShellOptions): void {
  const was = scope.options;
  scope.options = options;
  if (!isBashOptions(options)) return;
  const before = isBashOptions(was) ? was.posix : undefined;
  if (before === options.posix) return;
  if (options.posix === true) setVariable(scope, 'POSIXLY_CORRECT', 'y');
  else
    scope.variables.update('POSIXLY_CORRECT', (variable) => ({
      ...variable,
      set:
        options.posix === false
          ? undefined
          : { paths: 'some', text: null, elements: undefined },
    }));
}

// Turns POSIX mode on or off as POSIXLY_CORRECT now holds, after a write, an unset or a
// return changed the variable.
export function posixFollows(scope: Scope): void {
  const { options } = scope;
  if (!isBashOptions(options)) return;
  const { set } = scope.variables.get('POSIXLY_CORRECT');
  let bash: OptionState = null;
  if (set === undefined) {
    if (scope.variables.surelyUnset('POSIXLY_CORRECT')) bash = false;
  } else if (set.paths === 'all') bash = true;
  scope.options = {
    ...options,
    posix: options.variant === 'posix' && bash !== true ? null : bash,
  };
}
