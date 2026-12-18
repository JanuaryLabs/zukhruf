// The environment a command starts with, from the variables of the scope and of each
// function call being walked (ADR 0010).
import { MAINTAINED, tracked } from './maintained.ts';
import { isBashOptions } from './options.ts';
import type { Environment, EnvironmentValue, Place } from './reached.ts';
import { type Scope, exportedFunction } from './scope.ts';
import type { ShellVariant } from './shell-variant.ts';
import { UNSET, type Unlisted, type Variable } from './variables.ts';

export const UNKNOWN: EnvironmentValue = { kind: 'unknown' };
export const MAYBE_UNSET: EnvironmentValue = { kind: 'maybe-unset' };
export const UNSET_VALUE: EnvironmentValue = { kind: 'unset' };

// What the environment holds where two paths meet: set where both set it alike, unknown
// where both set it, unset where neither does, else maybe unset (undefined: set on no
// path).
function joinValues(
  a: EnvironmentValue | undefined,
  b: EnvironmentValue | undefined,
): EnvironmentValue | undefined {
  if (a === undefined && b === undefined) return undefined;
  if (a?.kind === 'set' && b?.kind === 'set' && a.value === b.value) return a;
  const kinds = [a?.kind ?? 'unset', b?.kind ?? 'unset'];
  if (kinds.every((kind) => kind === 'unset')) return UNSET_VALUE;
  return kinds.some((kind) => kind === 'unset' || kind === 'maybe-unset')
    ? MAYBE_UNSET
    : UNKNOWN;
}

export const textValue = (text: string | null): EnvironmentValue =>
  text === null ? UNKNOWN : { kind: 'set', value: text };

// One variable context of a name: what the shell holds of it there, null where the paths
// hold two different things, and whether the context may not hold it at all (a call's
// `local "$n"` of a name the walk does not know may have hidden it or not).
interface Context {
  readonly held: Variable | null;
  readonly maybe: boolean;
}

// The variable contexts of `name`, the innermost first: the one the scope sees, then what
// each call being walked hid of its caller's, from the innermost call out. zsh passes on
// only the one the scope sees: a `local` that is not exported hides the caller's export
// (see localize in declarations.ts), and one of a name the walk does not know may have.
const contexts = (scope: Scope, name: string): Context[] =>
  scope.options.variant === 'zsh'
    ? [
        {
          held: scope.variables.get(name),
          maybe: scope.locals.some(
            (frame) => frame.unnamed !== null && !frame.hidden.has(name),
          ),
        },
      ]
    : [
        { held: scope.variables.get(name), maybe: false },
        ...scope.locals
          .toReversed()
          .flatMap((frame): Context[] =>
            frame.hidden.has(name)
              ? [{ held: frame.hidden.get(name)!, maybe: false }]
              : frame.unnamed === null
                ? []
                : [{ held: frame.unnamed.get(name) ?? UNSET, maybe: true }],
          ),
      ];

// What the environment holds of a name from its contexts. bash builds the environment from
// every variable context, the innermost first, and passes over one that is not exported
// or not set (bash 5.3): `export G=1; f(){ local G=2; unset G; git c; }` runs git with
// G=1. A variable the scope holds no fact of may be set where `unlisted` says so, and one
// no export took by name may be exported where `unlisted` says so: the rest gives it, or,
// where an outer context gives the name, the two join.
function contextValue(
  [context, ...outer]: readonly Context[],
  unlisted: Unlisted,
): EnvironmentValue | undefined {
  if (context === undefined) return undefined;
  const below = () => contextValue(outer, unlisted);
  const { held, maybe } = context;
  const own = (): EnvironmentValue | undefined => {
    if (held === null) return MAYBE_UNSET;
    if (held.exported === undefined) {
      const inherited = below();
      return held.set === undefined ||
        unlisted !== 'exported' ||
        inherited === undefined
        ? inherited
        : joinValues(textValue(held.set.text), inherited);
    }
    // One exported by name but set on no path may be set where `unlisted` says so; where
    // the rest may hold any name, the rest gives it.
    if (held.set === undefined) {
      const inherited = below();
      return unlisted === 'unset' ||
        (unlisted === 'exported' && inherited === undefined)
        ? inherited
        : joinValues(UNKNOWN, inherited);
    }
    const value = textValue(held.set.text);
    return held.exported === 'all' && held.set.paths === 'all'
      ? value
      : joinValues(value, below());
  };
  return maybe ? joinValues(below(), own()) : own();
}

// The environment a command starts with (ADR 0010): each variable exported by its name,
// maybe unset where a path does not export it or does not set it, each export a call's
// `local` hides, the exported functions, whose text the walk does not give, and `unknown`
// for every other name, one exported as the rest too, where a name the walk does not know
// may have been exported.
export function exportedEnvironment(scope: Scope): Environment {
  const variables = new Map<string, EnvironmentValue>();
  const names = new Set([
    ...scope.variables.names(),
    ...scope.locals.flatMap((frame) => [
      ...frame.hidden.keys(),
      ...(frame.unnamed?.keys() ?? []),
    ]),
  ]);
  for (const name of names) {
    const value = contextValue(contexts(scope, name), scope.variables.unlisted);
    if (value !== undefined) variables.set(name, value);
  }
  // A name unset by name is unset in the environment too, where no outer context gives it,
  // though the rest may hold any other.
  if (scope.variables.unlisted === 'exported')
    for (const name of scope.variables.unsetNames()) {
      const value = contextValue(
        contexts(scope, name),
        scope.variables.unlisted,
      );
      variables.set(name, value ?? UNSET_VALUE);
    }
  for (const [name, paths] of scope.exportedFunctions)
    variables.set(
      exportedFunction(name),
      paths === 'all' ? UNKNOWN : MAYBE_UNSET,
    );
  // bash's SHELLOPTS and BASHOPTS are readonly: a write the walk reads is refused, and
  // what a child gets is the text of the live options (see startScope).
  if (isBashOptions(scope.options))
    for (const mirror of ['SHELLOPTS', 'BASHOPTS'])
      if (variables.get(mirror)?.kind === 'set') variables.set(mirror, UNKNOWN);
  // zsh passes its environment's IFS on, whatever the line does to its own, until the
  // line exports IFS; it then passes the one the line exports, or none (zsh 5.9.1).
  if (scope.passedIFS !== undefined)
    variables.set(
      'IFS',
      !scope.variables.mayExport('IFS') ? scope.passedIFS : MAYBE_UNSET,
    );
  return {
    variables,
    rest: scope.variables.unlisted === 'exported' ? 'unknown' : 'unset',
  };
}

// What a command the shell runs gets of each variable the shell maintains whose value it
// passes as it runs the command (see Passed in maintained.ts): `variables` is what the
// scope and the command's own assignments give, and `exec` says whether `exec` runs it.
// In sh, each name is the join of what dash and bash pass.
export function passMaintained(
  variables: Map<string, EnvironmentValue>,
  variant: ShellVariant,
  exec: boolean,
): void {
  const shells = MAINTAINED[variant];
  const names = new Set(
    shells.flatMap((rows) =>
      [...rows].flatMap(([name, row]) =>
        row.start === 'unknown' || row.passed === 'scope' ? [] : [name],
      ),
    ),
  );
  for (const name of names) {
    const scoped = variables.get(name);
    const value = shells
      .map((rows): EnvironmentValue | undefined => {
        const row = tracked(rows, name);
        if (row === undefined) return scoped;
        switch (row.passed) {
          case 'scope':
            return scoped;
          case 'program':
            return UNKNOWN;
          case 'forked-program':
            return exec ? scoped : UNKNOWN;
          case 'level':
            // Any command but one `exec` runs may be one the shell runs with a fork.
            return exec ? UNKNOWN : joinValues(UNKNOWN, scoped);
        }
      })
      .reduce(joinValues);
    if (value === undefined) variables.delete(name);
    else variables.set(name, value);
  }
}

export function localPlace(
  cwd: string | null,
  environment: Environment,
  scope: Scope,
): Place {
  return {
    kind: 'local',
    cwd,
    environment,
    variables: scope.variables.texts(),
  };
}
