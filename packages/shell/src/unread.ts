// The scope after a script the walk did not read ran in this shell.
import { forgetOptions } from './options.ts';
import { type Ready, type Scope, clone, joinReady } from './scope.ts';
import { forgetAll } from './variable-writes.ts';
import { type Ends, type Reach, type Walker, readyNow } from './walker.ts';

// The scope after a script the walk did not read ran in this shell, or once the passes of
// a loop or the calls one in another run out: the folder, the positional parameters,
// each variable, nameref target, integer attribute, what `local` hid and each shell
// option are unknown, each variable
// may be unset or exported (through the rest where no export took it by name), one the
// scope holds no fact of too, and each export and exported function may be taken back.
// Each function keeps the body the walk read, which the script may have declared again
// or unset (redefinable, ADR 0014), and each alias its text, as any word may be an alias
// the script defined from then on (see Shadowed); an alias counts from the next line and
// none is removed, any builtin may be shadowed, and each call being walked may have hidden
// any variable.
export function unread(walker: Walker, scope: Scope): Scope {
  return unreadFrom(readyNow(walker), scope);
}

// The scope after a script the walk did not read, which ran at `now` (see Ready).
export function unreadFrom(now: Ready, scope: Scope): Scope {
  scope.cwd = null;
  scope.positional = null;
  forgetAll(scope);
  for (const [name, alias] of scope.aliases)
    scope.aliases.set(name, {
      text: alias.text,
      ready: joinReady(alias.ready, now),
    });
  scope.unaliased.clear();
  scope.options = forgetOptions(scope.options);
  const { variables } = scope;
  for (const name of variables.names())
    variables.update(name, (variable) => ({
      set: variable.set && { ...variable.set, paths: 'some' },
      exported: variable.exported && 'some',
      integer: variable.integer && 'some',
      nameref: variable.nameref === undefined ? undefined : null,
    }));
  variables.unlisted = 'exported';
  for (const [name, declared] of scope.functions)
    scope.functions.set(
      name,
      declared.kind === 'unknown'
        ? { kind: 'unknown', paths: 'some' }
        : { kind: 'redefinable', declaration: declared.declaration },
    );
  for (const name of scope.exportedFunctions.keys())
    scope.exportedFunctions.set(name, 'some');
  for (const frame of scope.locals) {
    for (const name of frame.hidden.keys()) frame.hidden.set(name, null);
    frame.unnamed = new Map(
      [...variables.names(), ...(frame.unnamed?.keys() ?? [])].map((name) => [
        name,
        null,
      ]),
    );
  }
  if (!('since' in scope.shadowed)) scope.shadowed = { since: now };
  return scope;
}

// The paths out of a script the walk did not read that ran in this shell, each with the
// scope `unread` gives: it may run on, exit, or jump where `reach` lets a command of it
// jump (`eval "$x"` may break the loop around it). A function it calls returns to it, so
// a call of one the walk does not read runs on or exits.
export function unreadEnds(walker: Walker, scope: Scope, reach: Reach): Ends {
  const at = unread(walker, scope);
  const ends: Ends = new Map([
    ['next', at],
    ['exit', clone(at)],
  ]);
  if (reach.function) ends.set('return', clone(at));
  for (let level = 1; level <= reach.loops; level += 1) {
    ends.set(`break ${level}`, clone(at));
    ends.set(`continue ${level}`, clone(at));
  }
  return ends;
}
