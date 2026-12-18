// Function frames: what `local` hides of the caller's variables, and what a call's
// return gives back.
import { joinOptions, restored } from './options.ts';
import { type Frame, type Scope, clone, joinHidden } from './scope.ts';
import {
  posixFollows,
  setShellOptions,
  unexportVariable,
  withText,
} from './variable-writes.ts';
import { UNSET, type Variable } from './variables.ts';

// `declare -g` in a function writes the global variable of each name, which the walk does
// not follow through the calls being walked: each name it writes, and each a call hides,
// is unknown.
export function globally(
  scope: Scope,
  names: readonly string[],
  clause: () => void,
): void {
  for (const frame of scope.locals)
    for (const name of frame.hidden.keys()) frame.hidden.set(name, null);
  clause();
  for (const name of names)
    scope.variables.update(name, (variable) => withText(variable, null));
}

// What `local` hides of `name` in the call of `frame`: what it holds now, or, once a
// name the walk does not know was hidden, the join of that with what it held then, as
// that may have hidden this one already.
export function hidden(
  frame: Frame,
  scope: Scope,
  name: string,
): Variable | null {
  const now = scope.variables.get(name);
  return frame.unnamed === null
    ? now
    : joinHidden(now, frame.unnamed.get(name) ?? UNSET);
}

// The scope `at` once a call returns: what its `local` hid and the positional parameters
// are the caller's again, unless the path exits the shell, whose EXIT traps run inside the call. Once it hid a name the
// walk does not know, each variable it did not hide by name is what it was then or what
// it is now: the join of the two. The options it saved (see Frame) are given back where
// it saved them on every path and, in zsh, local_options holds; where either may not
// hold, the options are the join of the saved ones and those of now.
export function returned(at: Scope, gives: boolean): Scope {
  const scope = clone(at);
  const frame = scope.locals.pop();
  if (!gives || frame === undefined) return scope;
  scope.positional = frame.positional;
  if (frame.restores !== null) {
    const { saved, paths } = frame.restores;
    const { options } = scope;
    const restores = options.variant === 'zsh' ? options.localOptions : true;
    const back = restored(saved, options);
    if (restores === true && paths === 'all') setShellOptions(scope, back);
    else if (restores !== false)
      setShellOptions(scope, joinOptions(back, options));
  }
  for (const [name, was] of frame.hidden) reveal(scope, name, was);
  const { unnamed } = frame;
  if (unnamed === null) {
    if (frame.hidden.has('POSIXLY_CORRECT')) posixFollows(scope);
    return scope;
  }
  for (const name of new Set([...unnamed.keys(), ...scope.variables.names()]))
    if (!frame.hidden.has(name))
      reveal(
        scope,
        name,
        joinHidden(scope.variables.get(name), unnamed.get(name) ?? UNSET),
      );
  posixFollows(scope);
  return scope;
}

// Gives back to the caller what `local` hid of its variable `name`: when the paths hid
// two different things, its value is unknown, and it may be unset and may be exported
// (ADR 0008, ADR 0010).
function reveal(scope: Scope, name: string, was: Variable | null): void {
  if (was === null) {
    scope.variables.update(name, (variable) => ({
      set: { paths: 'some', text: null, elements: undefined },
      exported: 'some',
      integer: variable.integer && 'some',
      nameref: variable.nameref === undefined ? undefined : null,
    }));
    return;
  }
  if (was.exported === undefined) unexportVariable(scope, name);
  scope.variables.put(name, was);
}
