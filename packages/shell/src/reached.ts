import type {
  BinaryCmd,
  Stmt,
  Redirect as SyntaxRedirect,
  Word as SyntaxWord,
} from 'sh-syntax';

import type { ShellVariant } from './shell-variant.ts';

/** Where the line starts. No field has a default (ADR 0004). */
export interface Start {
  /**
   * The folder the line starts in; null when not known. The shell sets PWD to it where the
   * environment gives no PWD or this same path; an environment's PWD may name the folder
   * through a link, which bash and zsh keep, so the walk leaves PWD unknown there. `cd`
   * moves both (ADR 0010).
   */
  readonly cwd: string | null;
  /**
   * The exported variables the shell starts with, as a place's environment gives them (ADR
   * 0010). `~`, `$HOME` and a `cd` with no operand read its HOME, as bash reads the HOME
   * variable; with no HOME, `~` is the user's home from the password file, which the walk
   * does not know.
   */
  readonly environment: Environment;
  /**
   * The host's file reader: the text of the file at an absolute path, read as the line's
   * user, as `(path) => readFileSync(path, 'utf8')` reads it. It throws Node's error where
   * it cannot read the file: `ENOENT` is no such file, and `EACCES`, `EISDIR`, `ELOOP` and
   * `ENOTDIR` a file there that cannot be read, after which the walk follows each shell's
   * rule (a `.` that fails, a search that goes on or stops). Any other error propagates
   * (ADR 0005, ADR 0012). The walk reads and walks the file of `source` and `.` and the
   * startup files of a nested shell with it; without a reader each file is unknown, an
   * `UnwalkedScript`.
   */
  readonly read?: (path: string) => string;
}

/** An item of the walk, in the order the shell meets it. `kind` tells which. */
export type Reached =
  Script | ProgramCommand | UnknownProgramCommand | UnwalkedScript;

/** A word whose value the walk knows. */
export interface KnownWord {
  /** Tells a known word from an unknown word. */
  readonly kind: 'known';
  /** The field after quote removal, with `~`, `$HOME`, each variable and each positional parameter the walk knows filled in. */
  readonly value: string;
  /** The word after quote removal, with each expansion as written: `"$x/a"` is `$x/a`. */
  readonly text: string;
  /** The sh-syntax node of the word. */
  readonly node: SyntaxWord;
}
/**
 * A word that holds an expansion the walk cannot resolve: one field whose value it does not
 * know (`"$x"`), or, unquoted, any number of fields (`$x`). Or a word with a `{}` in the
 * command of `find -exec`, which find replaces with a path it finds (`{} ;`), or with as
 * many as fit (`{} +`).
 */
export interface UnknownWord {
  /** Tells an unknown word from a known word. */
  readonly kind: 'unknown';
  /** The word after quote removal, with each expansion as written: `"$x/a"` is `$x/a`. */
  readonly text: string;
  /** The sh-syntax node of the word. */
  readonly node: SyntaxWord;
}
/**
 * One field of a simple command (ADR 0002): a word of the text, or one of the fields an
 * unquoted expansion or `"$@"` makes of it, each with that word's `text` and `node`.
 */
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
  /** 0 for the line; +1 for each shell that a command starts. eval, trap's action, alias and an array in the program's place keep the depth. */
  readonly depth: number;
  /** Where the script starts to run. */
  readonly place: Place;
  /** Where the text of the script comes from: the line, a file, or another script (ADR 0016). */
  readonly source: ScriptSource;
  /** The Word of a node of this script, with what the walk knew at its start. */
  word(node: SyntaxWord): Word;
}

/**
 * Where the text of a script comes from (ADR 0016). `line` and the two file kinds are
 * roots; every other kind names, in `in`, the script that holds its text. Follow `in` up
 * to a root to learn whether the text is the line's own or a file's.
 *
 * - `line`: the line itself, at depth 0.
 * - `file`: a file at `path` the walk read: `source` or `.`'s, or `/dev/null` on a
 *   shell's stdin.
 * - `startup-file`: a file at `path` that a shell reads as it starts (BASH_ENV, zshenv,
 *   a login or interactive file).
 * - `argument`: a word a command gives a shell as its script: `bash -c`'s, `su -c`'s, a
 *   runner's `-c` or shell mode, the words ssh and watch join.
 * - `heredoc`, `here-string`: the text redirected to a shell's stdin.
 * - `pipe`: what the left side of a pipe writes to a shell (`echo 'git push' | bash`).
 * - `eval`: eval's arguments, joined.
 * - `emulate`: the command of zsh's `emulate -c`.
 * - `trap`: trap's action, where a signal or the shell's exit runs it; `in` is the script
 *   that ran `trap`.
 * - `alias`: an alias's text in place of the words that name it, followed by the rest of
 *   those words; `in` is the script whose words named it, and `definedIn` the script that
 *   ran the `alias` that defined it.
 * - `array`: a known array in the program's place (`"${a[@]}"`), spelled out.
 * - `split`: a command whose program word, or a word a wrapper reads, field splitting
 *   changes (`x="rm -rf"; $x /`), or a `"$@"` that a wrapper reads (`env -u A "$@"`),
 *   spelled out again.
 */
export type ScriptSource =
  | { readonly kind: 'line' }
  | { readonly kind: 'file' | 'startup-file'; readonly path: string }
  | {
      readonly kind:
        | 'argument'
        | 'heredoc'
        | 'here-string'
        | 'pipe'
        | 'eval'
        | 'emulate'
        | 'trap'
        | 'array'
        | 'split';
      /** The script whose text holds this one. */
      readonly in: Script;
    }
  | {
      readonly kind: 'alias';
      /** The script whose words named the alias; the words after them end its text. */
      readonly in: Script;
      /**
       * The script that ran the `alias` that defined the alias in the program's place. An
       * alias whose value ends in a blank expands the next word as an alias too; this names
       * the first alias's definer only.
       */
      readonly definedIn: Script;
    };

/** A variable of an environment that is set, to this value, on every path into the command. */
export interface SetValue {
  /** Tells a set value from an unknown, maybe-unset or unset one. */
  readonly kind: 'set';
  /** The value. */
  readonly value: string;
}
/** A variable of an environment that is set on every path into the command, to a value the walk does not know. */
export interface UnknownValue {
  /** Tells an unknown value from a set, maybe-unset or unset one. */
  readonly kind: 'unknown';
}
/**
 * A variable of an environment that some paths into the command set and others do not:
 * one exported it or set it and another did not, or one unset it, or a script the walk
 * did not read may have unset it. Its value is not known.
 */
export interface MaybeUnsetValue {
  /** Tells a maybe-unset value from a set, unknown or unset one. */
  readonly kind: 'maybe-unset';
}
/**
 * A variable of an environment that no path into the command sets, where the rest may hold
 * any name: `env -u NAME` under an unknown rest, sudo's policy, which drops BASH_ENV and ENV
 * whatever the caller gives, or `export "$n"; unset NAME`.
 */
export interface UnsetValue {
  /** Tells an unset value from a set, unknown or maybe-unset one. */
  readonly kind: 'unset';
}
/** What an environment holds for a variable it names (ADR 0010). */
export type EnvironmentValue =
  SetValue | UnknownValue | MaybeUnsetValue | UnsetValue;
/**
 * The variables of a process environment (ADR 0010): each name the walk knows, and what
 * every other name is. `{ variables: new Map(), rest: 'unset' }` is a clean start.
 */
export interface Environment {
  /** Each variable the walk knows, with what the paths into the command give it. */
  readonly variables: ReadonlyMap<string, EnvironmentValue>;
  /**
   * What each name `variables` does not hold is: `unset` on every path, or `unknown`, set or
   * not, to a value the walk does not know, after a command that may have exported a name
   * the walk does not know (`export "$n"`, a write to an unknown name under `set -a`, a
   * script the walk does not read) or a start whose rest is unknown.
   */
  readonly rest: 'unset' | 'unknown';
}

/** A place on this machine. */
export interface LocalPlace {
  /** Tells a local place from a remote place. */
  readonly kind: 'local';
  /**
   * The folder; null once a `cd` goes where the text does not say, where paths in two
   * folders meet, after a script the walk does not read (`eval "$x"`, `$x` as the program
   * word, a call of a function it cannot read), and past the loop and call limits.
   */
  readonly cwd: string | null;
  /**
   * What the program starts with: exports, the prefix NAME=value, each env wrapper, and
   * each exported function as `BASH_FUNC_NAME%%`, whose text the walk does not give.
   */
  readonly environment: Environment;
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

/**
 * A shell execution environment (POSIX "shell execution environment", bash "command execution
 * environment"): the one shell, with its folder, variables, functions, options and traps, that
 * runs a command. Two commands that hold the same object run in the same shell, so a `cd` or an
 * assignment in the first holds for the second; compare them with `===`. A subshell is a new
 * environment that starts as a copy of its parent's and changes nothing of it: `( )`, `$( )`,
 * backticks, `<( )` and `>( )`, a statement sent with `&`, a coprocess, and each command of a
 * pipe, each forked from the pipe's shell, but the last one in zsh and in bash under `shopt -s
 * lastpipe` (where the walk cannot tell whether lastpipe is on, the last one counts as the
 * pipe's own shell, where it may run). A
 * shell that a command starts (`bash -c`, `sh` with a heredoc, `ssh`) is a new environment too,
 * whose parent is the command's. `source`, `.`, `eval`, a function's body and a trap's action
 * run in the environment of the shell that runs them.
 */
export interface ExecutionEnvironment {
  /**
   * The environment that forked this one or ran the command that started it; null for the
   * shell that runs the line.
   */
  readonly parent: ExecutionEnvironment | null;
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
  /**
   * The words after the program word, as the wrappers pass them: npm drops its own options and
   * the `--` that ends them. One Word per field the shell makes: an unquoted expansion splits on
   * IFS (in zsh only under sh_word_split or with `${=P}`) and `"$@"` makes one field per
   * positional parameter, so several Words may share one `node` and `text` (`$P`, `"$@"`), and an
   * unquoted expansion that is empty leaves no Word. A word whose fields the walk does not know is
   * one UnknownWord, and so is a field of an expanded value that holds a pattern where the shell
   * matches it against the files (bash and sh; zsh under glob_subst or with `${~P}`). Each word that
   * env makes of its -S string is one Word too, with the `node` and `text` of the string's word.
   */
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
  /** The shell execution environment the command runs in. */
  readonly executionEnvironment: ExecutionEnvironment;
}
/** A simple command whose program word the walk knows. */
export interface ProgramCommand extends SimpleCommand {
  /** Tells a command with a known program word from the other items. */
  readonly kind: 'program';
  /** The program word. */
  readonly program: KnownWord;
  /** The base name: /usr/bin/git is git. */
  readonly name: string;
  /**
   * Whether the program word, or the wrapper word the shell looks up in front of it
   * (`sudo` of `sudo git push`), may not run the program it names, because a layer the
   * walk cannot read may stand in front of it (ADR 0014): a function the environment may
   * give, as a start or a remote place whose rest is `unknown` may in bash and sh; a
   * function or an alias a script the walk did not read may have defined (`source` of a
   * file it cannot read, `eval "$x"`, a startup file); or the image's ENTRYPOINT, to
   * which `docker run` and `docker compose run` with no `--entrypoint` pass the words; or,
   * on another machine, the config of npm exec or pnpm exec that the environment there
   * may set, in front of the runner's command.
   * The walk reads the program the words name, and the host's policy decides. Where a
   * function it cannot read is surely given (`export -f`, an environment's
   * `BASH_FUNC_name%%`, two bodies on two paths), the item is the function's word and an
   * `unknown-text` item follows. False where no such layer may stand there: a declared
   * function is walked at the call.
   */
  readonly mayBeShadowed: boolean;
}
/** A simple command whose program word is an unknown word. */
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
   * `depth`: past the nesting limit of 4, a fifth `-S` that env reads in turn, or a function
   * call past the limit of 8 calls one in another. `unknown-text`: the text holds an
   * expansion the walk cannot resolve, or it comes from a file or a program's output
   * (`curl … | bash`), or it is the body of a function the walk cannot read (one a shell
   * exported to this one with `export -f`, or one that two paths declare with two bodies),
   * or it is an `-S` string of env whose words the walk cannot name: a `${VAR}` in it is not
   * given as set, GNU's env and Apple's make different words of it, or it stands in a
   * command whose words are not as written (the command of xargs, of `sudo -s` or of
   * `sudo -i`, and each script inside it).
   * `unknown-option`: a wrapper, xargs, ssh, watch, su or docker has an option its
   * synopsis does not have, or a word of unknown value where an option may still stand,
   * before its command or script is fixed (`watch "$x" git push`, `pnpm exec -c "$x"`),
   * or operands that its owners read differently (`env -- - git push`, `env - -u X git push`),
   * so the walk cannot tell the command after it.
   * `npm-environment`: npx or npm exec, whose environment on this machine (or the line on
   * another) may set a key of npm's config
   * that names a program or code it reaches besides its command (`npm_config_*` or
   * `NPM_CONFIG_*`, with `_` or `-`: script-shell, node-options, editor),
   * or `call` with no command; or pnpm exec, whose environment may set node-options
   * (`pnpm_config_node_options` or `PNPM_CONFIG_NODE_OPTIONS`) (ADR 0006).
   * `unread-shell`: a shell whose language the walk does not read (csh, tcsh, pwsh, nu…)
   * starts with words after its name, which may give it a script (`-c` text, a script
   * file), or with a script fed to its stdin; the walk does not read its options either,
   * so any word after its name counts (ADR 0003).
   */
  readonly reason:
    | 'depth'
    | 'unknown-text'
    | 'unknown-option'
    | 'npm-environment'
    | 'unread-shell';
  /** The command that would run the script (eval, bash -c, ssh…). */
  readonly by: ProgramCommand;
}
