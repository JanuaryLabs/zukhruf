// A walker: where the walk stands in a script, and the paths out of a statement.
import type { File, Stmt } from 'sh-syntax/sync';

import type { NpmLoad, NpmParser } from './npm-exec.ts';
import type {
  PathFrame,
  Reached,
  RemotePlace,
  Script,
  Substitution,
} from './reached.ts';
import { type Alias, type Ready, type Scope, join } from './scope.ts';
import type { ShellParser } from './shell-parser.ts';
import type { ShellVariant } from './shell-variant.ts';
import type { FedText } from './words.ts';

// Where a path leaves a statement: to the next one, out of the shell (`exit`), out of the
// function (`return`), or out of the loop that many loops up (`break N`, `continue N`);
// or to the next one where the command is known to have failed (`failed`) or passed
// (`passed`), which a command gives and `statement` folds into `next` for each caller but
// an `&&` or `||` list or a condition, which runs the part after it by that status.
export type Edge =
  | 'next'
  | 'failed'
  | 'passed'
  | 'exit'
  | 'return'
  | `break ${number}`
  | `continue ${number}`;

// The paths out of a statement, by the edge each leaves on, with the join of their scopes.
// An edge no path takes is absent: its paths are unreachable (bottom, which joins to the
// other side).
export type Ends = Map<Edge, Scope>;

export const next = (scope: Scope): Ends => new Map([['next', scope]]);

// Adds a path to `ends` on `edge`: where one already reaches it, their scopes join.
export function add(ends: Ends, edge: Edge, scope: Scope): Ends {
  ends.set(edge, join(ends.get(edge), scope));
  return ends;
}

// Adds the paths of `more` to `ends`.
export function merge(ends: Ends, more: Ends): Ends {
  for (const [edge, scope] of more) add(ends, edge, scope);
  return ends;
}

// Takes the paths that leave on `edge` out of `ends`, leaving the others: on `next`, the
// paths that fall through to the next statement, leaving its jumps.
export function take(ends: Ends, edge: Edge): Scope | undefined {
  const taken = ends.get(edge);
  ends.delete(edge);
  return taken;
}

// The scope of every path out of a statement, whatever edge it leaves on; undefined when
// none leaves it.
export const joined = (ends: Ends): Scope | undefined =>
  [...ends.values()].reduce<Scope | undefined>(join, undefined);

// The paths that fall through to the next statement after `scope` and the jumps of `ends`.
export const falling = (ends: Ends, scope: Scope | undefined): Ends =>
  scope === undefined ? ends : merge(ends, next(scope));

// Where the jumps of a command go: how many loops of this shell stand around it, and
// whether a function's body holds it. bash ignores a `break` or `continue` outside a loop,
// and a `return` outside a function, with an error (bash 5.3). A function's body, a
// subshell and each side of a pipe start in no loop; a nested shell starts in neither.
export interface Reach {
  readonly loops: number;
  readonly function: boolean;
}

export const OUTSIDE: Reach = { loops: 0, function: false };

// The line, from 1, of a byte offset in a script's text.
const lineNumber = (source: Buffer, offset: number): number =>
  source.subarray(0, offset).toString().split('\n').length;

// The moment a definition runs in `walker`: the last line of the statement being read in
// its text and in each text around it that eval or an alias read.
export function readyNow(walker: Walker): Ready {
  const ready = new Map<Script, number>();
  for (let at: Walker | null = walker; at !== null; at = at.outer)
    if (at.top !== null)
      ready.set(
        at.script,
        at.oneRead ? Infinity : lineNumber(at.source, at.top.end),
      );
  return ready;
}

// Whether a definition counts at the statement `walker` reads: its text was read after the
// definition ran, or its statement starts on a later line.
export function isReady(walker: Walker, ready: Ready): boolean {
  const line = ready.get(walker.script);
  return (
    line === undefined ||
    (walker.top !== null && lineNumber(walker.source, walker.top.start) > line)
  );
}

// The host's file reader (Start.read), and the tree of each file one walk parsed, by its
// path, with the text and variant it parsed: a file that each pass of a loop sources is
// parsed once.
export interface HostFiles {
  readonly read: (path: string) => string;
  readonly trees: Map<string, ParsedFile>;
}

interface ParsedFile {
  readonly text: string;
  readonly variant: ShellVariant;
  readonly file: File;
}

// The steps of a walk that returns `T`: the items it reaches and its request for npm's
// parser (NPM_LOAD), whose answer the driver gives back to `next`.
export type Steps<T> = Generator<Reached | NpmLoad, T, NpmParser>;

// npm's parser once the walk of a line has asked for it (null before), shared by every
// script of the line.
export interface NpmSlot {
  parser: NpmParser | null;
}

export interface Walker {
  readonly parser: ShellParser;
  // The host's file reader (Start.read), null without one.
  readonly files: HostFiles | null;
  readonly npm: NpmSlot;
  // Whether the shell is interactive (-i), null where the walk does not know.
  readonly interactive: boolean | null;
  readonly source: Buffer;
  readonly depth: number;
  // How many scripts that eval or an alias make stand around this one, and the
  // walker of the one around it (null for a line or a nested shell's script).
  readonly rereads: number;
  readonly outer: Walker | null;
  // zsh reads a -c string in one go, as one line.
  readonly oneRead: boolean;
  // The statement of the script's own list being walked.
  top: Stmt | null;
  // The host of ssh or the container of docker, for a script that runs there.
  readonly remote: RemotePlace | null;
  // Whether a layer the walk cannot read stands in front of every command of this script
  // (ADR 0014): an image's ENTRYPOINT (`docker run img sh -c '…'` passes `sh -c '…'` to
  // it), or a function that a script the walk did not read may have declared again,
  // whose known body this is.
  readonly unseenLayer: boolean;
  readonly repeated: boolean;
  // Whether the program that started the process of this script may have changed the words of
  // its command, which the walk still gives as written (xargs, #9234; sudo -s and -i, #11883).
  // An env -S may take its program from any of them, so there it is a script the walk does
  // not read (see pastSplits). Reading the words of both makes this field needless.
  readonly rewritten: boolean;
  readonly script: Script;
  // The statements a `time` keyword holds, whose words begin with time's options.
  readonly timed: Set<Stmt>;
  // The script that the left side of a pipe writes, by the statement on its right side
  // (null when it is not literal text): a shell there with no script of its own runs it.
  readonly piped: Map<Stmt, FedText | null>;
  path: PathFrame[];
  substitution: Substitution | null;
  reach: Reach;
  // Whether errexit is ignored where the walk stands: in the condition of an if, a while
  // or an until, in a part of an `&&` or `||` list but the last, after a `!`, and in
  // every command that a compound command or a function runs from there (bash(1) `set`
  // -e; POSIX XCU 2.8.1). A `set -e` there takes effect once the walk leaves it.
  ignoresErrexit: boolean;
  // How many function calls stand around the commands (see CALL_DEPTH).
  readonly calls: number;
  // A pass of a loop that only finds the scope at its head (see `fixpoint`).
  silent: boolean;
  // The aliases bash expanded in a function's body as it read the declaration; null for
  // any other text, which expands the aliases of its scope.
  readonly expands: ReadonlyMap<string, Alias> | null;
  // The loop whose pass is being walked, null outside any loop of this shell (see
  // LoopMemo).
  memo: LoopMemo | null;
}

// What the walk keeps of a loop of this shell while the loops around it run their passes:
// the head its last fixpoint reached, and the loops one pass of its body reaches, in the
// order it reaches them (a loop in a function the body calls twice counts twice). The
// next time a pass reaches it, its fixpoint starts from that head (see `fixpoint`).
export interface LoopMemo {
  head: Scope | undefined;
  readonly inner: LoopMemo[];
  visits: number;
}
