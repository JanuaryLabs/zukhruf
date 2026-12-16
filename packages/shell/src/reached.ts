import type {
  BinaryCmd,
  Stmt,
  Redirect as SyntaxRedirect,
  Word as SyntaxWord,
} from 'sh-syntax';

import type { ShellVariant } from './shell-variant.ts';

/** Where the line starts. No field has a default (ADR 0004). */
export interface Start {
  /** The folder the line starts in; null when not known. */
  readonly cwd: string | null;
  /** The home folder for `~` and `$HOME`; null when not known. */
  readonly home: string | null;
  /** The exported variables the shell starts with; null for a value not known. */
  readonly environment: ReadonlyMap<string, string | null>;
}

export type Reached =
  Script | ProgramCommand | UnknownProgramCommand | UnwalkedScript;

export interface KnownWord {
  readonly kind: 'known';
  readonly value: string;
  readonly text: string;
  readonly node: SyntaxWord;
}
export interface UnknownWord {
  readonly kind: 'unknown';
  readonly text: string;
  readonly node: SyntaxWord;
}
export type Word = KnownWord | UnknownWord;

export interface Script {
  readonly kind: 'script';
  readonly stmts: readonly Stmt[];
  readonly text: string;
  readonly variant: ShellVariant;
  /** 0 for the line; +1 for each shell that a command starts. eval, alias and env -S keep the depth. */
  readonly depth: number;
  readonly place: Place;
  /** The Word of a node of this script, with what the walk knew at its start. */
  word(node: SyntaxWord): Word;
}

export interface LocalPlace {
  readonly kind: 'local';
  readonly cwd: string | null;
  /** What the program starts with: exports, the prefix NAME=value, each env wrapper. */
  readonly environment: ReadonlyMap<string, string | null>;
  /** The shell variables at the command, exported or not. */
  readonly variables: ReadonlyMap<string, string | null>;
}
export interface RemotePlace {
  readonly kind: 'remote';
  readonly via: 'ssh' | 'docker';
}
export type Place = LocalPlace | RemotePlace;

export interface Wrapped {
  readonly name: string;
  readonly words: readonly Word[];
}
export interface Assignment {
  readonly name: string;
  readonly value: Word;
}
export interface Redirection {
  readonly fd: number | null;
  readonly op: string;
  readonly target: Word | null;
  readonly node: SyntaxRedirect;
}

export type PathFrame =
  | {
      readonly kind: 'list';
      readonly list: readonly Stmt[];
      readonly index: number;
    }
  | {
      readonly kind: 'binary';
      readonly cmd: BinaryCmd;
      readonly side: 'x' | 'y';
    };
export interface Substitution {
  readonly stmt: Stmt;
  readonly path: readonly PathFrame[];
  readonly outer: Substitution | null;
}

interface SimpleCommand {
  readonly script: Script;
  readonly stmt: Stmt;
  readonly depth: number;
  readonly place: Place;
  readonly assignments: readonly Assignment[];
  readonly wrappers: readonly Wrapped[];
  readonly args: readonly Word[];
  readonly redirects: readonly Redirection[];
  readonly stdin: string | null;
  readonly stdout: 'inherited' | 'redirected';
  /** watch runs it again and again. */
  readonly repeated: boolean;
  readonly path: readonly PathFrame[];
  readonly substitution: Substitution | null;
}
export interface ProgramCommand extends SimpleCommand {
  readonly kind: 'program';
  readonly program: KnownWord;
  /** The base name: /usr/bin/git is git. */
  readonly name: string;
}
export interface UnknownProgramCommand extends SimpleCommand {
  readonly kind: 'unknown-program';
  readonly program: UnknownWord;
}
export interface UnwalkedScript {
  readonly kind: 'unwalked';
  readonly reason: 'depth' | 'unknown-text';
  /** The command that would run the script (eval, bash -c, ssh…). */
  readonly by: ProgramCommand;
}
