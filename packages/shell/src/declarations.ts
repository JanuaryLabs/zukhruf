// What `declare`, `export`, `local`, `typeset` and `readonly` do to the scope.
import type { Assign, CallExpr, DeclClause, Lit, Word } from 'sh-syntax/sync';

import { globally, hidden } from './frames.ts';
import { nth } from './nth.ts';
import { isBashOptions } from './options.ts';
import { type Scope, everyPath } from './scope.ts';
import {
  anyUnexport,
  assignVariable,
  elementName,
  exportAny,
  exportVariable,
  forgetAll,
  forgetNumber,
  holdsNoWrite,
  storeVariable,
  target,
  unexportVariable,
  writtenValue,
} from './variable-writes.ts';
import type { Walker } from './walker.ts';
import { wordFields, wordValue } from './words.ts';

// sh's declaration utilities: export and readonly (XCU 2.9.1.1), and local, which dash and
// bash have.
const POSIX_DECLARATIONS: ReadonlySet<string> = new Set([
  'export',
  'readonly',
  'local',
]);

// The clause of a call of sh that runs export, readonly or local, as mvdan/sh's LangBash
// reads the same words (its LangPOSIX reads them as a call), or null for any other call.
// A word that starts with a name and an unquoted `=` is an assignment, whose value neither
// splits nor globs, and any other word is an operand, which does (probed in dash 0.5.13
// and sh as bash 5.3: `x='a  b'; export G=$x` exports `a  b`, `export "G"=$x` exports a,
// `v='G=1 H=2'; export $v` exports G=1 and H=2, `export G=*` exports `*`).
export function posixDeclaration(cmd: CallExpr): DeclClause | null {
  const [first, ...words] = cmd.args;
  const variant = first?.parts.length === 1 ? first.parts[0] : undefined;
  if (variant?.type !== 'Lit' || !POSIX_DECLARATIONS.has(variant.value))
    return null;
  return {
    type: 'DeclClause',
    start: cmd.start,
    end: cmd.end,
    variant,
    args: words.map(declarationArg),
    assigns: cmd.assigns,
  };
}

// A word of a declaration as mvdan/sh's LangBash reads it: `NAME=value`, a naked NAME, or
// any other word, naked.
function declarationArg(word: Word): Assign {
  const arg = {
    type: 'Assign',
    start: word.start,
    end: word.end,
    append: false,
    index: null,
    array: null,
  } as const;
  const [head, ...tail] = word.parts;
  if (head?.type !== 'Lit')
    return { ...arg, naked: true, name: null, value: word };
  const assignment = /^([a-z_]\w*)=/i.exec(head.value);
  if (assignment === null) {
    if (tail.length === 0 && /^[a-z_]\w*$/i.test(head.value))
      return { ...arg, naked: true, name: head, value: null };
    return { ...arg, naked: true, name: null, value: word };
  }
  const name = nth(assignment, 1);
  const after = name.length + 1;
  const parts =
    head.value.length === after
      ? tail
      : [litFrom(head, after, head.value.slice(after)), ...tail];
  const [part] = parts;
  return {
    ...arg,
    naked: false,
    name: litFrom(head, 0, name),
    value:
      part === undefined
        ? null
        : { type: 'Word', start: part.start, end: word.end, parts },
  };
}

// The literal `value`, which starts `offset` bytes into the literal `lit`.
function litFrom(lit: Lit, offset: number, value: string): Lit {
  const start = lit.start + offset;
  const end = start + Buffer.byteLength(value);
  const at = (to: number) => ({
    offset: to,
    line: lit.valuePos.line,
    column: lit.valuePos.column + to - lit.start,
  });
  return {
    type: 'Lit',
    start,
    end,
    valuePos: at(start),
    valueEnd: at(end),
    value,
  };
}

// What `declare`, `export`, `local`, `typeset` or `readonly` does to the scope. bash and
// sh refuse `local` outside a function, which then assigns nothing (bash 5.3); zsh takes
// it there.
export function declare(walker: Walker, cmd: DeclClause, scope: Scope): Scope {
  if (
    cmd.variant?.value === 'local' &&
    scope.locals.length === 0 &&
    isBashOptions(scope.options)
  )
    return scope;
  const written = writtenArgs(walker, cmd, scope);
  if (cmd.variant?.value === 'local')
    saveOptions(scope, written === null ? null : declFlags(walker, cmd, scope));
  // `export -f`, and `declare -f` or `typeset -f`, name functions.
  if (declaresFunctions(walker, cmd, scope)) {
    exportFunctions(walker, cmd, scope, written);
    return scope;
  }
  if (declares(walker, cmd, scope, /^-\w*g/) && scope.locals.length > 0)
    globally(scope, declNames(cmd, written), () =>
      declareVariables(walker, cmd, scope, written),
    );
  else declareVariables(walker, cmd, scope, written);
  return scope;
}

// `local -` in a function saves the shell options, which its return gives back (bash 5.3
// builtins/declare.def and variables.c, dash 0.5.13 local; probed); an option word the
// walk does not know may be `-` (null `flags`). The first save holds.
export function saveOptions(
  scope: Scope,
  flags: readonly string[] | null,
): void {
  const frame = scope.locals.at(-1);
  if (
    frame === undefined ||
    !isBashOptions(scope.options) ||
    frame.restores?.paths === 'all'
  )
    return;
  if (flags === null)
    frame.restores ??= { saved: scope.options, paths: 'some' };
  else if (flags.includes('-'))
    frame.restores = { saved: scope.options, paths: 'all' };
}

// The variables `declare`, `export`, `local`, `typeset` or `readonly` writes, hides,
// exports or gives attributes.
function declareVariables(
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
  written: readonly WrittenArg[] | null,
): void {
  // A word the walk does not know may assign any variable.
  if (written === null) forgetAll(scope);
  localize(walker, cmd, scope, written);
  // `-i` and `+i` count for the values the clause assigns.
  setIntegers(walker, cmd, scope, written);
  if (declares(walker, cmd, scope, /^-\w*n/))
    defineNamerefs(walker, cmd, scope, written);
  else {
    for (const assign of cmd.args)
      if (!assign.naked) assignVariable(walker, assign, scope);
    for (const word of written ?? []) assignWritten(scope, word);
    // `+n` takes the nameref back after the clause writes through it.
    if (declares(walker, cmd, scope, /^\+\w*n/)) dropNamerefs(cmd, scope);
  }
  exportVariables(walker, cmd, scope, written);
}

// A word of a clause that names a variable only once expanded (`declare "$n=git"`): the
// name, and the value after the first `=` (undefined when it holds none).
interface WrittenArg {
  readonly name: string;
  readonly value: string | undefined;
  readonly append: boolean;
}

// The fields of a clause's operand words, past its options, that bash reads as a name or
// an assignment once expanded (`v='G=1 H=2'; export $v` writes G and H, probed); null when
// the walk does not know the fields of one of them.
function writtenArgs(
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
): WrittenArg[] | null {
  const written: WrittenArg[] = [];
  for (const { name, value } of cmd.args) {
    if (name !== null || value === null) continue;
    const fields = wordFields(walker.source, value, scope, 'word');
    if (fields === null) return null;
    for (const text of fields) {
      if (/^[-+]/.test(text)) continue;
      const assignment = /^([^=]*?)(\+?)=(.*)$/s.exec(text);
      written.push(
        assignment === null
          ? { name: text, value: undefined, append: false }
          : {
              name: nth(assignment, 1),
              value: nth(assignment, 3),
              append: assignment[2] === '+',
            },
      );
    }
  }
  return written;
}

// The names a clause gives: each literal one, and each word that names one once expanded.
const declNames = (
  cmd: DeclClause,
  written: readonly WrittenArg[] | null,
): string[] => [
  ...cmd.args.flatMap(({ name }) => (name === null ? [] : [name.value])),
  ...(written ?? []).map(({ name }) => name),
];

// `declare "$n=git"` writes the variable n names, as `NAME=v` does (`+=` adds to it); an
// element (`a[i]=v`) is not kept, and a name bash refuses writes nothing.
function assignWritten(
  scope: Scope,
  { name, value, append }: WrittenArg,
): void {
  if (value === undefined) return;
  const element = elementName(name);
  if (element !== null) {
    if (!holdsNoWrite(scope, element.index)) forgetAll(scope);
    forgetNumber(scope, element.name);
    return;
  }
  if (!/^[a-z_]\w*$/i.test(name)) return;
  storeVariable(scope, name, (variable) =>
    writtenValue(
      scope,
      variable,
      value,
      scope.variables.value(variable),
      append,
    ),
  );
}

// The option words of a `declare`, `export`, `local`… clause.
const declFlags = (walker: Walker, cmd: DeclClause, scope: Scope): string[] =>
  cmd.args.flatMap(({ name, value }) =>
    name === null && value
      ? [wordValue(walker.source, value, scope, 'word') ?? '']
      : [],
  );

// Whether `declare`, `typeset` or `local` has an option word that `option` matches:
// `/^-\w*n/` for `-n`, which makes its names namerefs.
export function declares(
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
  option: RegExp,
): boolean {
  const variant = cmd.variant?.value;
  return (
    (variant === 'declare' || variant === 'typeset' || variant === 'local') &&
    declFlags(walker, cmd, scope).some((flag) => option.test(flag))
  );
}

// `declare -i n` gives n the integer attribute, and `declare +i n` takes it back.
function setIntegers(
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
  written: readonly WrittenArg[] | null,
): void {
  const gives = declares(walker, cmd, scope, /^-\w*i/);
  if (!gives && !declares(walker, cmd, scope, /^\+\w*i/)) return;
  for (const name of declNames(cmd, written)) {
    const variable = target(scope, name);
    if (variable === null) continue;
    scope.variables.update(variable, (held) => ({
      ...held,
      integer: gives ? 'all' : undefined,
    }));
  }
}

// `declare +n r` makes r a plain variable again, which holds the name it referred to.
function dropNamerefs(cmd: DeclClause, scope: Scope): void {
  for (const { name } of cmd.args) {
    if (name === null) continue;
    const variable = scope.variables.get(name.value);
    if (variable.nameref === undefined) continue;
    scope.variables.put(name.value, {
      ...variable,
      set: { paths: 'all', text: variable.nameref, elements: undefined },
      nameref: undefined,
    });
  }
}

// `declare -n r=x` makes r a nameref of x: a write to r writes x, and `$r` reads x, which
// the walk leaves unknown. A nameref with no value, or one the walk does not know, names a
// variable the walk does not know.
function defineNamerefs(
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
  written: readonly WrittenArg[] | null,
): void {
  const refs = [
    ...cmd.args.flatMap(({ name, value, naked }) =>
      name === null
        ? []
        : [
            {
              name: name.value,
              named:
                naked || value === null
                  ? null
                  : wordValue(walker.source, value, scope, 'assignment'),
            },
          ],
    ),
    ...(written ?? []).map(({ name, value }) => ({
      name,
      named: value ?? null,
    })),
  ];
  for (const { name, named } of refs)
    scope.variables.update(name, (variable) => ({
      ...variable,
      set: { paths: 'all', text: null, elements: undefined },
      nameref: named !== null && /^[a-z_]\w*$/i.test(named) ? named : null,
    }));
}

// `export NAME[=value]` and `declare -x` (or `typeset -x` or `local -x`) give NAME to
// the commands this shell runs, or the variable a nameref NAME names. A word the walk does
// not know may name any variable, one the scope holds no fact of too.
function exportVariables(
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
  written: readonly WrittenArg[] | null,
): void {
  const flags = declFlags(walker, cmd, scope);
  const variant = cmd.variant?.value;
  const declares =
    variant === 'declare' || variant === 'typeset' || variant === 'local';
  const exports =
    variant === 'export' ||
    (declares && flags.some((flag) => /^[-+]\w*x/.test(flag)));
  if (!exports) return;
  // `export -n`, and `declare +x`, `typeset +x` or `local +x`, take the export back.
  const unexport =
    (variant === 'export' && flags.some((flag) => /^-\w*n/.test(flag))) ||
    (declares && flags.some((flag) => /^\+\w*x/.test(flag)));
  for (const name of declNames(cmd, written)) {
    const variable = target(scope, name);
    if (variable === null) continue;
    if (unexport) unexportVariable(scope, variable);
    else exportVariable(scope, variable);
  }
  if (written === null) {
    const { variables } = scope;
    if (unexport)
      for (const name of variables.names())
        variables.update(name, (variable) => ({
          ...variable,
          exported: anyUnexport(variable.exported),
        }));
    else variables.unlisted = 'exported';
  }
}

// Whether `export`, `declare` or `typeset` has the option -f, which makes its names
// functions.
const declaresFunctions = (
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
): boolean =>
  ['export', 'declare', 'typeset'].includes(cmd.variant?.value ?? '') &&
  declFlags(walker, cmd, scope).some((flag) => /^[-+]\w*f/.test(flag));

// `export -f NAME` and `declare -fx NAME` give the function NAME to the shells this one
// starts, through the environment; `export -nf` and `declare -f +x` take it back. bash
// exports no name that is not a function.
function exportFunctions(
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
  written: readonly WrittenArg[] | null,
): void {
  const flags = declFlags(walker, cmd, scope);
  const variant = cmd.variant?.value;
  const unexport =
    variant === 'export'
      ? flags.some((flag) => /^-\w*n/.test(flag))
      : flags.some((flag) => /^\+\w*x/.test(flag));
  if (
    variant !== 'export' &&
    !unexport &&
    !flags.some((flag) => /^-\w*x/.test(flag))
  )
    return;
  for (const name of declNames(cmd, written)) {
    const declared = scope.functions.get(name);
    if (unexport) scope.exportedFunctions.delete(name);
    else if (everyPath(declared)) scope.exportedFunctions.set(name, 'all');
    else if (scope.functions.has(name) || 'since' in scope.shadowed)
      exportAny(scope.exportedFunctions, [name], false);
  }
  if (written === null)
    exportAny(
      scope.exportedFunctions,
      unexport ? scope.exportedFunctions.keys() : scope.functions.keys(),
      unexport,
    );
}

// `local NAME`, and `declare` or `typeset` without -g, in a function make NAME a variable
// of the call, as zsh's `readonly`, its `typeset -r`, does too (zsh 5.9.1, probed:
// `x=/etc; f() { readonly x=/tmp; }; f; echo $x` prints /etc; bash writes the
// caller's), with no integer attribute or nameref of the caller's (bash 5.3): its value
// is the caller's again once the call returns. In bash `local NAME` with no value leaves
// it unset in the shell (probed: `x=1; f() { local x; echo ${x-u}; }` prints u, and
// POSIXLY_CORRECT so made turns POSIX mode off for the call), with the caller's export
// attribute; a shell started in the call still gets the caller's exported value, as the
// environment passes over a context that is not set (see environment.ts contextValue;
// probed: `export x=1; f(){ local x; env; }` gives x=1). zsh makes it empty, and the walk
// keeps it set to a text it does not know there. zsh makes it unexported unless -x
// exports it, and passes no NAME of the caller on while it hides it (Src/params.c
// createparam makes a new local with no PM_EXPORTED; probed: `export A=1; f() { local
// A=2; env; }; f` passes no A, `local -x A=2` passes A=2). An option the walk does not know
// may be -g, so what the call does to NAME is unknown after it.
function localize(
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
  written: readonly WrittenArg[] | null,
): void {
  const frame = scope.locals.at(-1);
  const variant = cmd.variant?.value;
  const flags = declFlags(walker, cmd, scope);
  const zsh = scope.options.variant === 'zsh';
  if (
    frame === undefined ||
    (variant !== 'local' &&
      variant !== 'declare' &&
      variant !== 'typeset' &&
      !(zsh && variant === 'readonly')) ||
    flags.some((flag) => /^-\w*[gpF]/.test(flag))
  )
    return;
  const naked = new Set([
    ...cmd.args.flatMap(({ name, naked }) =>
      name !== null && naked ? [name.value] : [],
    ),
    ...(written ?? []).flatMap(({ name, value }) =>
      value === undefined ? [name] : [],
    ),
  ]);
  const bash = scope.options.variant === 'bash';
  // A word the walk does not know may name any variable.
  if (written === null)
    frame.unnamed ??= new Map(
      scope.variables.names().map((name) => [name, scope.variables.get(name)]),
    );
  for (const name of declNames(cmd, written)) {
    if (written === null) {
      frame.hidden.set(name, null);
      continue;
    }
    if (!frame.hidden.has(name))
      frame.hidden.set(name, hidden(frame, scope, name));
    scope.variables.update(name, (variable) => {
      const local = {
        ...variable,
        exported: zsh ? undefined : variable.exported,
        integer: undefined,
        nameref: undefined,
      };
      if (!naked.has(name)) return local;
      if (bash) return { ...local, set: undefined };
      return {
        ...local,
        set: {
          paths: variable.set?.paths ?? 'all',
          text: null,
          elements: undefined,
        },
      };
    });
  }
}
