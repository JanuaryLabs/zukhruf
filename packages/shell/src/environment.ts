// The environment a command starts with, from the variables of the scope and of each
// function call being walked (ADR 0010).
import { isBashOptions } from './options.ts';
import type { Environment, EnvironmentValue, Place } from './reached.ts';
import { type Scope, exportedFunction } from './scope.ts';
import { UNSET, type Unlisted, type Variable } from './variables.ts';

export const UNKNOWN: EnvironmentValue = { kind: 'unknown' };
export const MAYBE_UNSET: EnvironmentValue = { kind: 'maybe-unset' };

// What the environment holds where two paths meet: set where both set it alike, unknown
// where both set it, else maybe unset (undefined: set on no path).
function joinValues(
  a: EnvironmentValue | undefined,
  b: EnvironmentValue | undefined,
): EnvironmentValue | undefined {
  if (a === undefined && b === undefined) return undefined;
  if (a?.kind === 'set' && b?.kind === 'set' && a.value === b.value) return a;
  return a === undefined ||
    b === undefined ||
    a.kind === 'maybe-unset' ||
    b.kind === 'maybe-unset'
    ? MAYBE_UNSET
    : UNKNOWN;
}

// One variable context of a name: what the shell holds of it there, null where the paths
// hold two different things, and whether the context may not hold it at all (a call's
// `local "$n"` of a name the walk does not know may have hidden it or not).
interface Context {
  readonly held: Variable | null;
  readonly maybe: boolean;
}

// The variable contexts of `name`, the innermost first: the one the scope sees, then what
// each call being walked hid of its caller's, from the innermost call out.
const contexts = (scope: Scope, name: string): Context[] => [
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
// G=1. A variable the scope holds no fact of may be set where `unlisted` says so.
function contextValue(
  [context, ...outer]: readonly Context[],
  unlisted: Unlisted,
): EnvironmentValue | undefined {
  if (context === undefined) return undefined;
  const below = () => contextValue(outer, unlisted);
  const { held, maybe } = context;
  const own = (): EnvironmentValue | undefined => {
    if (held === null) return MAYBE_UNSET;
    if (held.exported === undefined) return below();
    if (held.set === undefined)
      return unlisted === 'unset' ? below() : joinValues(UNKNOWN, below());
    const value: EnvironmentValue =
      held.set.text === null ? UNKNOWN : { kind: 'set', value: held.set.text };
    return held.exported === 'all' && held.set.paths === 'all'
      ? value
      : joinValues(value, below());
  };
  return maybe ? joinValues(below(), own()) : own();
}

// The environment a command starts with (ADR 0010): each exported variable, maybe unset
// where a path does not export it or does not set it, each export a call's `local` hides,
// the exported functions, whose text the walk does not give, and `unknown` for every other
// name where a name the walk does not know may have been exported.
export function exportedEnvironment(scope: Scope): Environment {
  const variables = new Map<string, EnvironmentValue>();
  const names = new Set([
    ...scope.variables
      .names()
      .filter((name) => scope.variables.get(name).exported !== undefined),
    ...scope.locals.flatMap((frame) => [
      ...frame.hidden.keys(),
      ...(frame.unnamed?.keys() ?? []),
    ]),
  ]);
  for (const name of names) {
    const value = contextValue(contexts(scope, name), scope.variables.unlisted);
    if (value !== undefined) variables.set(name, value);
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
      scope.variables.get('IFS').exported === undefined
        ? scope.passedIFS
        : MAYBE_UNSET,
    );
  return {
    variables,
    rest: scope.variables.unlisted === 'exported' ? 'unknown' : 'unset',
  };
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
