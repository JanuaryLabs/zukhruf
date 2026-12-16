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

/** An item of the walk, in the order the shell meets it. `kind` tells which. */
export type Reached =
  Script | ProgramCommand | UnknownProgramCommand | UnwalkedScript;

/** A word whose value the walk knows. */
export interface KnownWord {
  /** Tells a known word from an unknown word. */
  readonly kind: 'known';
  /** The word after quote removal, with `~`, `$HOME` and each variable the walk knows filled in. */
  readonly value: string;
  /** The word after quote removal, with each expansion as written: `"$x/a"` is `$x/a`. */
  readonly text: string;
  /** The sh-syntax node of the word. */
  readonly node: SyntaxWord;
}
/** A word that holds an expansion the walk cannot resolve. */
export interface UnknownWord {
  /** Tells an unknown word from a known word. */
  readonly kind: 'unknown';
  /** The word after quote removal, with each expansion as written: `"$x/a"` is `$x/a`. */
  readonly text: string;
  /** The sh-syntax node of the word. */
  readonly node: SyntaxWord;
}
/** One word of a simple command (ADR 0002). */
export type Word = KnownWord | UnknownWord;

/** A text that one shell runs: the line, or a script that a command runs in turn. */
export interface Script {
  /** Tells a script from the other items of the walk. */
  readonly kind: 'script';
  /** The statements of the script, in the sh-syntax tree. */
  readonly stmts: readonly Stmt[];
  /** The text of the script. The node offsets of `stmts` count its UTF-8 bytes. */
  readonly text: string;
  /** The language the script was parsed in. */
  readonly variant: ShellVariant;
  /** 0 for the line; +1 for each shell that a command starts. eval, trap's action, alias, an array in the program's place and env -S keep the depth. */
  readonly depth: number;
  /** Where the script starts to run. */
  readonly place: Place;
  /** The Word of a node of this script, with what the walk knew at its start. */
  word(node: SyntaxWord): Word;
}

/** A place on this machine. */
export interface LocalPlace {
  /** Tells a local place from a remote place. */
  readonly kind: 'local';
  /** The folder; null once a `cd` goes where the text does not say. */
  readonly cwd: string | null;
  /** What the program starts with: exports, the prefix NAME=value, each env wrapper. */
  readonly environment: ReadonlyMap<string, string | null>;
  /** The shell variables at the command, exported or not. */
  readonly variables: ReadonlyMap<string, string | null>;
}
/** A place on another machine: the line does not say its folder or environment. */
export interface RemotePlace {
  /** Tells a remote place from a local place. */
  readonly kind: 'remote';
  /** The command that starts the shell there: `ssh`, or `docker run` or `docker exec`. */
  readonly via: 'ssh' | 'docker';
}
/** Where a script or a simple command runs. */
export type Place = LocalPlace | RemotePlace;

/** A wrapper that the walk took off before the program word. */
export interface Wrapped {
  /** The base name of the wrapper: `/usr/bin/env` is `env`. */
  readonly name: string;
  /** The options and operands of the wrapper, without its name. */
  readonly words: readonly Word[];
}
/** A `NAME=value` in front of a simple command. */
export interface Assignment {
  /** The name of the variable. */
  readonly name: string;
  /** The value. `NAME=` has the empty known word. */
  readonly value: Word;
}
/** A redirection of a statement. */
export interface Redirection {
  /** The file descriptor written before the operator; null when none is written. */
  readonly fd: number | null;
  /** The operator as written: `>`, `>>`, `>&`, `<<`, `<<<`, `&>`. */
  readonly op: string;
  /** The word after the operator: a file, a file descriptor or a heredoc delimiter. */
  readonly target: Word | null;
  /** The sh-syntax node of the redirection. */
  readonly node: SyntaxRedirect;
}

/**
 * One level of a command's path: a statement in a list (joined by `;`, a
 * newline or `&`), or a side of `|`, `|&`, `&&` or `||`.
 */
export type PathFrame =
  | {
      /** A statement in a list. */
      readonly kind: 'list';
      /** The list. `list[index].background` tells a statement sent with `&`. */
      readonly list: readonly Stmt[];
      /** The place of the statement in the list. */
      readonly index: number;
    }
  | {
      /** A side of a binary command. */
      readonly kind: 'binary';
      /** The binary command. */
      readonly cmd: BinaryCmd;
      /** The side: `x` is the left one, `y` the right one. */
      readonly side: 'x' | 'y';
    };
/** A `$( )`, backticks or `<( )` that holds a command. */
export interface Substitution {
  /** The statement whose word, assignment or redirection holds the substitution. */
  readonly stmt: Stmt;
  /** The frames from the list of its script down to `stmt`. */
  readonly path: readonly PathFrame[];
  /** The substitution around this one; null when none. */
  readonly outer: Substitution | null;
}

/** What each simple command has, whether the walk knows its program word or not. */
interface SimpleCommand {
  /** The script that holds the command. */
  readonly script: Script;
  /** The statement of the command in the tree of `script`. */
  readonly stmt: Stmt;
  /** The depth of `script`. */
  readonly depth: number;
  /** Where the command runs. */
  readonly place: Place;
  /** The command's own `NAME=value` prefix. */
  readonly assignments: readonly Assignment[];
  /** The wrappers in front of the program word, in order. */
  readonly wrappers: readonly Wrapped[];
  /** The words after the program word. */
  readonly args: readonly Word[];
  /** The redirections of the statement. */
  readonly redirects: readonly Redirection[];
  /** The text of the heredoc or here-string that the last redirection of fd 0 feeds; null when none. */
  readonly stdin: string | null;
  /** `redirected` when stdout goes to a pipe, a file, or a `$( )`, backticks or `<( )`. */
  readonly stdout: 'inherited' | 'redirected';
  /** watch runs it again and again. */
  readonly repeated: boolean;
  /** The frames from the list of its script down to `stmt`, outermost first. */
  readonly path: readonly PathFrame[];
  /** The innermost substitution around the command; null when none. */
  readonly substitution: Substitution | null;
}
/** A simple command whose program word the walk knows. */
export interface ProgramCommand extends SimpleCommand {
  /** Tells a command with a known program word from the other items. */
  readonly kind: 'program';
  /** The program word. */
  readonly program: KnownWord;
  /** The base name: /usr/bin/git is git. */
  readonly name: string;
}
/** A simple command whose program word holds an expansion the walk cannot resolve. */
export interface UnknownProgramCommand extends SimpleCommand {
  /** Tells a command with an unknown program word from the other items. */
  readonly kind: 'unknown-program';
  /** The program word. */
  readonly program: UnknownWord;
}
/** A script that a command runs and the walk does not read. */
export interface UnwalkedScript {
  /** Tells an unwalked script from the other items. */
  readonly kind: 'unwalked';
  /**
   * `depth`: past the nesting limit of 4. `unknown-text`: the text holds an expansion the
   * walk cannot resolve, or it comes from a file or a program's output (`curl … | bash`).
   * `unknown-option`: a wrapper, xargs, ssh, watch, su or docker has an option its
   * synopsis does not have, so the walk cannot tell the command after it.
   */
  readonly reason: 'depth' | 'unknown-text' | 'unknown-option';
  /** The command that would run the script (eval, bash -c, ssh…). */
  readonly by: ProgramCommand;
}
