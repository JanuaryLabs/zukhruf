# Shell

> **Accepted 2026-12-16 by Ezz.** The glossary of the package. zukhruf's docs guide names this file `CONTEXT.md` (`docs/writing-package-docs.md:13`); the lib-creator skill calls it GLOSSARY.md.

How bash runs a command line, read before it runs: the simple commands of the line, the program each one runs, and the folder and environment it runs with. The words are mvdan/sh's and bash(1)'s where they have one. The words below have one meaning each in the documents of this package.

## Language

### The text

**Shell line**:
The text of one command line as a host gets it, such as the `command` of a Bash tool call: `ShellLine`. It can hold many simple commands, joined by `;`, a newline, `&&`, `||` and `|`.
_Avoid_: Command (a simple command is one part of a line), command string

**Shell parser**:
mvdan/sh's parser on one Go runtime, started from the module of sh-syntax's `main.wasm` that the host compiles and gives (`ShellParser`, ADR 0007), or that `ShellParser.load()` compiles from the sh-syntax installed beside the package, for a host that runs from node_modules. It parses the line and each script that the line's walk reads. After a failure that breaks its runtime, it starts a new one from the same module.
_Avoid_: Processor (sh-syntax's word for one runtime), engine, wasm loader

**Go runtime**:
One running instance of the Go program in `main.wasm`. A stack overflow inside it can leave it broken for the parses after it; the shell parser then drops it.
_Avoid_: Worker, VM

**Shell variant**:
The language that a text is parsed in: `bash`, `posix` or `zsh`. Three of mvdan/sh's `LangVariant` (`LangBash`, `LangPOSIX`, `LangZsh`).
_Avoid_: Dialect (agent-plugin's word for the agent's shell), language, sh, ksh

**Script**:
A text that one shell runs from its start: the line itself, or a text that a command gives to a shell (`bash -c 'x'`, a heredoc on `sh`, the command of `ssh host x`, `su USER -c x`, `flock FILE -c x`, `script -c x`), or a text that a shell reads again in place (`eval`, `trap`'s action, an alias, an array in the program's place).
_Avoid_: Subscript, nested command

**Script source**:
Where the text of a script comes from (`Script.source`, ADR 0016). Three kinds are roots: the line, a file that `source` or `.` reads (and `/dev/null` on a shell's stdin), and a startup file. Every other kind names, in `in`, the script whose text holds it: the script whose words carried a `-c` argument, a heredoc, a here-string, a pipe's left side, eval's or `emulate -c`'s text, an array or a split word; for an alias, the script whose words named it (its value is followed by the rest of those words), with the script that defined it in `definedIn` (the first alias's only, where a value ending in a blank chains another), and for a trap's action, the script that set it. Following `in` up ends at a root, which tells the line's own text from a file's.
_Avoid_: Origin, provenance (the field is `source`)

**Depth**:
How many shells stand around a script: 0 for the line, 1 for the script of a `bash -c` in it, and so on. `eval`, `trap`'s action, an alias and an array in the program's place keep the depth, because the same shell reads them.
_Avoid_: Level, nesting

### The commands

**Simple command**:
A sequence of optional variable assignments followed by words and redirections, which the shell runs as one program (bash(1), SHELL GRAMMAR, "Simple Commands"). mvdan/sh's `CallExpr`; ShellCheck's `T_SimpleCommand`; tree-sitter-bash's `command`.
_Avoid_: Call (shell-lex's word), segment, command

**Program word**:
The word of a simple command that names what runs, once the wrappers in front of it are taken off. In `timeout 900 env A=1 git push`, the program word is `git`.
_Avoid_: Command name (tree-sitter's and PowerShell's word, which does not take off wrappers), executable, binary

**Logical command, direct command**:
ShellCheck's two answers to "which command is this": the direct command is the first word (`exec` in `exec ls`); the logical command is the program word (`ls`) (`ASTLib.hs:535-536`). This package gives the logical command as `name`, and the direct ones as `wrappers`.
_Avoid_: Real command

**Wrapper**:
A program whose synopsis runs the command after its own options and operands, with the same words: `env`, `timeout`, `gtimeout`, `nice`, `nohup`, `sudo`, `time`, `exec`, `caffeinate`, the zsh precommand modifiers `command`, `builtin`, `noglob`, `nocorrect`, the package runners `npx`, `npm exec` (and `npm x`), `pnpx`, `pnpm exec`, `pnpm dlx`, `bunx` (D6, Ezz 2026-12-16), the package managers `pnpm`, `pn` and `yarn`, whose name that is none of their own commands runs a script or a program (#9152), and `setsid`, `stdbuf`, `flock`, `ionice`, `chroot`, `doas`, `script` and `busybox`, whose command is one of its applets (ADR 0006). Its options are read by one getopt_long reader over a grammar generated from its owner's source, pinned by commit and sha256 (`scripts/grammars.ts`), and by a hand grammar for docker, pnpm, bunx, busybox and the builtins, so `sudo -u root sed` gives `sed`. `xargs`, `find -exec`, `ssh`, `docker run|exec`, `watch` and `su -c` are not wrappers: they start a command of their own, which the walk yields as another simple command.
_Avoid_: Prefix, launcher (shell-traps' word for npx and pnpm), runner (a package runner is a wrapper)

**npm's parser**:
`nopt` over the definitions of `@npmcli/config`, with which the walk reads the options of `npx` and `npm exec` as npm does (`NpmParser`). The walk loads it on the first npm runner it reads, by an internal request to the async driver of `ShellLine.walk` (ADR 0013).
_Avoid_: npm config (the config is npm's settings, not its reader), lazy module

**Unknown program**:
A simple command whose program word holds an expansion the walk cannot resolve: `$TOOL push`, `"$(which git)" status`, a brace expansion `{rm,-rf,x}` or a pattern `/usr/bin/gi?`. PowerShell returns null from `CommandAst.GetCommandName()` for the same case ("may not be known statically").
_Avoid_: Dynamic command, unreadable command (that is a text that does not parse)

**May be shadowed**:
A program command whose first looked-up word (the program word, or a wrapper word in front of it) may not run the program it names, because a layer the walk cannot read may stand in front of it: a function, for any name in a bash or sh whose environment's rest is unknown (a remote place, a start that says so), which may hold a `BASH_FUNC_NAME%%`; a function or an alias, for any name after a script the walk did not read (an alias from the next line on); a function or an alias the walk read before such a script, which the script may have defined again, where the walk reads the body or text it knows and flags every command in it (`Walker.unseenLayer`); a package.json script, for the program `pnpm NAME`, `yarn NAME` or `yarn run NAME` gives (#9152); the image's ENTRYPOINT, for every command `docker run` or `docker compose run` with no `--entrypoint` starts; and the npm and pnpm exec config of another machine's environment, for the runner `npx`, `npm exec` or `pnpm exec` there, unless the line itself sets a key of it there. The walk reads the program the words name, as the leaders do, and the host decides (`mayBeShadowed`, ADR 0014). Where the name is a builtin's, the function or alias may run in its place, so the builtin's own status, jump (`exit`, `return`, `break`, `continue`) or change of the scope is one path, and the other leaves the scope as a text the walk does not read does.
_Avoid_: May be a function (a function is one layer of three), maybe-function item, shadowed command

**Unwalked script**:
A script or command that a command runs and the walk does not read: a text whose value it does not know (`eval "$x"`, `bash -c "git $x"`, `curl x | bash`) or that it does not read (the command of ssh's `-o` ProxyCommand, LocalCommand, KnownHostsCommand or RemoteCommand; an `env -S` string of which GNU's and Apple's env make different words, whose `${VAR}` is not given as set, or that stands in the command of `xargs`, `sudo -s` or `sudo -i`, or in a script inside it, since the words there are not as written), the body of a function it cannot read that the shell surely has (one exported to the shell with `export -f`, one two paths declared with two bodies), the file of `source` or `.`, the file `BASH_ENV` names, which a nested bash runs before its script unless it starts under the name sh or privileged, and the zshenv files a nested zsh runs before its script, each where the host's reader does not give it or mvdan/sh cannot parse the sourced file (code in a startup file that the walk reads and cannot read in turn, a startup file it does not follow (zsh's login and interactive files, and those of sh started under another name or zsh started under the name of another shell), and the startup files of a shell on another machine, are an unseen layer in front of the script instead, ADR 0014), the file of a `source` or `.` on another machine, the startup files of a nested shell that an option word the walk does not know may make a login, interactive or privileged one, the startup files of `su`'s login shell, the options of a nested shell after an option word whose value the walk does not know (`bash "$flags" -c`), the command after an option that the wrapper's grammar does not have, after a word the wrapper reads that the shell may make none or several words of (`env -u $x echo git push`, #10159), or after a word whose value the walk does not know and that may be an option (`ssh "$o" h git push`), an abbreviated long option, an option classified as refused (`xargs --process-slot-var`), or an option-like word after `su`'s or `script`'s first operand (their owners differ on whether getopt permutes), or `env`'s `-` after `--` and a second `-` or an option after its `-` (GNU's env and Apple's read on differently), a script past the depth limit of 4, a function call past the limit of 8 calls one in another, the stdin of a shell, `ssh`, `su` or `npx` with no script and no stdin of its own after an `exec` with no command that gave the shell a stdin (`exec < s.sh; bash`), or the script of a shell whose language the walk does not read (`csh -c 'git push'`, `echo 'git push' | tcsh`; the unread shells are the login shells of nixpkgs and the shells ShellCheck names, less those the walk reads, with rbash, rksh, rzsh and hush). Its own word, made for this package.
_Avoid_: Skipped, ignored

### The words

**Word**:
One field of a simple command after quote removal: a word of the text, one of the fields that an unquoted expansion splits into on `IFS` or that `"$@"` makes (POSIX XCU 2.6.5), or one of the words that env makes of its `-S` string, each with the `text` and `node` of its word, so several Words may share one. An unquoted expansion that is empty makes none. A **known word** has a `value`: its text with the expansions the walk resolves filled in (`~` and `$HOME` from the HOME variable, which the start environment gives and the line may write, with `~` expanded at a word's start and after a `:` or `=` only where the shell expands it there, a variable that the line assigned or the start environment gives). An **unknown word** holds an expansion the walk cannot resolve: one field whose value it does not know (`"$x"`), any number of fields (`$x` unquoted), or, in bash and sh, a field of an expanded value that holds a pattern, or makes one with the text beside it, which the shell matches against the files. A word with a `{}` in the command of `find -exec` is unknown too: find replaces the `{}` with a path it finds, or before `+` with as many as fit (#9235). mvdan/sh's `Word.Lit()` gives "" for such a word (`nodes.go:657`).
_Avoid_: Literal (a known word can come from an expansion), token, argument

**Text** (of a word):
The word after quote removal, with each expansion the walk does not resolve kept as written: `"$x/a"` has the text `$x/a`.
_Avoid_: Raw, source

### Where it runs

**Start**:
What the host knows about where the line runs: the folder, the exported environment and, if the host gives one, a file reader, with which the walk reads the files of `source` and `.` and a nested shell's startup files; it throws Node's error where it cannot read a file, and the walk tells no such file (`ENOENT`) from a file there that cannot be read (`EACCES`, `EISDIR`, `ELOOP`, `ENOTDIR`), as the shells do (ADR 0012). The folder and the environment are required; a null folder says "not known". The home folder is the environment's HOME, as bash reads it for `~`, so the two cannot disagree; the shell sets PWD to the folder where the environment gives no PWD or that same path (an environment's PWD may name the folder through a link, which the walk cannot check, so PWD is unknown there), and `cd` moves PWD and OLDPWD with it, while `pushd` and `popd` leave the folder and PWD unknown. The environment gives each variable as a place's environment does: set to a value, set to a value not known, or maybe unset, and its **rest** says whether every other name is unset or unknown. bash and sh declare each function the environment gives (`BASH_FUNC_NAME%%`), so under an unknown rest any name may be one.
_Avoid_: Context, options

**Place**:
Where a simple command runs. A **local place** has a folder (null once a `cd` goes where the text does not say, after a `cd` that no `&&`, `||` or condition tests, which may fail and stay where it was, unless errexit ends the shell there, once paths in two folders meet, after a text the walk does not read such as `eval "$x"` or `$x` as the program word, after a call of a function it cannot read, past the loop and call limits, for `sudo -i` and `-R`, `su -l`, and `pnpm -r`, `-w`, `--filter` and `--filter-prod`), the environment the program starts with, and the shell variables. A **remote place** is the host of `ssh` or a container of `docker run|exec`; the line says nothing of its folder or environment.
_Avoid_: Machine (shell-lex's word), host

**Environment**:
The variables a program starts with: the exported variables and functions (`BASH_FUNC_NAME%%`), then its own `NAME=value` prefix, then each `env` wrapper (`-i` empties it, `-u NAME` drops NAME, `--env0-from` makes every variable unknown), pnpm's `--env-file` (every variable unknown, in the script of a `-c` too), `sudo` (its policy decides it: every variable unknown but BASH_ENV, ENV and exported functions, which it unsets, and what `-E` or `--preserve-env=LIST` keeps) and `doas` (every variable unknown) and `stdbuf` (`_STDBUF_I`, `_STDBUF_O`, `_STDBUF_E` and the preload variables). bash(1), ENVIRONMENT; env(1). Each variable in it is **set** (to a value, on every path into the command), **unknown** (set on every path, to a value the walk does not know) **maybe unset** (set on some paths and not on others) or **unset** (set on no path, where the rest may hold any other name), an `EnvironmentValue` (ADR 0010, #9033 amendment). Its **rest** is what every name it does not hold is: unset on every path, or unknown (set or not, to a value not known) once a name the walk does not know may be exported. bash builds it from every variable context of a function call, the innermost first, and passes over one that is not exported or not set. Every shell starts with IFS set to the default, so `export IFS` exports ` \t\n`; zsh passes on the IFS its own environment gave, as given, until the line exports IFS (ADR 0010, first amendment). bash and sh as bash export PWD and SHLVL as they start, dash PWD alone, and zsh PWD, SHLVL, `_`, OLDPWD and, where the environment gives none, HOME and LOGNAME. Of a variable it sets as it starts that the environment gives, a shell keeps the given value, sets its own and keeps it exported, passes its own only to the command it runs without a fork once a word read it, drops it, or unsets it, by name (a **start rule**); a given value is never taken where the shell uses its own (ADR 0010, #8846 amendment). In sh, `export`, `readonly` and `local` are declarations, as in bash, and the assignments before a POSIX special builtin stay set after it in POSIX mode (XCU 2.9.1.2): dash keeps them unexported, bash in POSIX mode exported (ADR 0010, #8912 and #8913 amendment).
_Avoid_: Vars, scope

**Execution environment**:
The one shell that runs a command, with its folder, variables, functions, options and traps: POSIX's "shell execution environment" and "subshell environment", bash's "command execution environment". A **subshell** is a new one that starts as a copy of its parent's and changes nothing of it: `( )`, `$( )`, backticks, `<( )`, `>( )`, `&`, a coprocess, and each command of a pipe but zsh's last and bash's last under `shopt -s lastpipe`. A shell a command starts (`bash -c`, `ssh`) is a new one too, whose parent is the command's; `source`, `eval` and a function's body run in the caller's. Not the **environment**, the variables a program starts with.
_Avoid_: Scope (the walk's own state of one path), process, context

**Maybe unset**:
A variable that some paths into a command set in its environment and others do not: an `export` in an `if` with no `else`, an `unset` in a branch, `set -a` on one path, `unset "$n"`, `export G` beside a write to a name the walk does not know, or a script it does not read, which may unset any variable.
_Avoid_: Optional, partial, null (null was the old type's "value not known")

**Stdout**:
Where a simple command's standard output goes: `inherited` (to the shell's own stdout) or `redirected` (a pipe, a file, a `$( )`, backticks or `<( )`, on the command or on a group around it).
_Avoid_: Filtered (shell-lex's word, which says why a guard cares)

### How it walks

**Oracle** (of a differential row):
Real bash, zsh and dash, which give the expected facts of a row of `shell-oracle.test.ts`: each program the shell started from PATH, with its words, its folder and the variables the row names (`src/testing/real-shells.ts`, ADR 0015). A row gives only its line and its start; the test fails where the shell started a program that no command of the walk explains, and a fact the walk does not know passes against any value. A row may name wrappers that run for real (timeout, nohup, watch, npm and others, each from the owner the walk's grammar reads), so what they start is seen too; sudo, su, ssh, doas and chroot never run for real.
_Avoid_: Golden file, expected value (the row holds none), pair harness (the scratch tool it replaces)

**Path**:
One way through the line that bash may take. Where the walk does not know which one bash takes, it walks each: at an `if`, a `case`, the right side of `&&` or `||` and a loop body, each branch is a path of its own, from the scope where it forks. A `test`, `[` or `[[ ]]` whose operands the walk knows has a **known status**: it passes or fails as the shell's does, so only the branch the shell takes is a path. A redirection of the statement that may fail makes the status of a test that passes unknown, so both branches are paths (`if [ -n x ] > /nonexistent/f; then echo A; else echo B; fi`). The builtin `exit` ends a path, and so do `return` in a function and `break` or `continue` in a loop; a function of that name, `enable -n`, or a redirection of the statement that may fail (`exit < nofile; git push`) lets the path run on. In the condition of a loop, a `break` ends the loop, and a `continue` tries the condition again or ends the loop, as the shells differ; neither runs the body (`until continue; do a; done; git push`). Under errexit (`set -e`) a command that fails ends the shell, so its failed path ends too, except where the shell ignores errexit: an `if`, `while` or `until` condition, a part of `&&` or `||` but the last, and after `!` (#9130). A loop's paths reach a fixpoint before the pass that yields its commands, and a function's body is a path of each call, walked where it is called (ADR 0009). A script the walk does not read may take any path out of where it runs, with every fact unknown.
_Avoid_: Branch (one side of one construct), flow

**Join**:
The scope where paths meet: a fact they give one value keeps it, and one they give two values is unknown (ADR 0008). ShellCheck's and Semgrep's dataflow call this merge a join.
_Avoid_: Merge, union (a union keeps both values, the join keeps neither)

**Shell options** (of the scope):
The options the walk reads, as one value whose fields are those of the shell's variant (bash and sh, or zsh), each on, off or unknown: allexport, errexit, the physical path of cd (zsh's chase_links and chase_dots), cdable_vars, bash's POSIX mode, lastpipe, sourcepath and privileged, zsh's privileged, local_options, sh_option_letters and rcs. The value is the one place the shell's variant lives. One reader fills it from every source, from the start environment's SHELLOPTS to a function's `local -`, and reads each command that sets options with that command's own argument grammar (ADR 0011). bash's POSIX mode follows POSIXLY_CORRECT where an assignment, a declaration, an `unset` or the return of a function changes the variable. After a builtin such as `mapfile` or `read`, arithmetic or an expansion writes it, the walk does not know the mode, unless the variable was surely set before (`mapfile POSIXLY_CORRECT <<< 1; x=git; x=a :; $x push` gives an unknown program, ADR 0009). SHELLOPTS and BASHOPTS are mirrors of the live options, whose text the walk does not know.
_Avoid_: Flags, settings

**Maintained variable**:
A variable the shell sets and keeps up itself (bash's RANDOM, UID, SHLVL, `_`, PWD; zsh's PPID, USERNAME), with one row per shell. A **tracked** row, of a variable the shell takes from its environment or exports as it starts (PATH, PWD, OLDPWD, SHLVL, `_`, zsh's CDPATH and HOME), says what the shell does to it as it starts (its **start rule**), at a write (stores the text, or replaces it with its own), in the environment of each command it runs (what the scope gives, the program's path, or SHLVL less one), and at `cd` (keeps the export or exports it). Every other row (its build, its process, the time, its counters, its prompts: bash's RANDOM and BASH_VERSION, zsh's PPID and USERNAME) is **untracked**: set to a value the walk does not know, exported only where the environment gave it and then maybe, and unknown after a write. sh takes the join of bash's and dash's rows. `src/maintained.ts`; ADR 0010, #8846 amendment and amendment of 2026-12-18.
_Avoid_: Special variable, dynamic variable (bash's word for those it computes as a word reads them)

**Variable** (of the scope):
What the walk knows of one shell variable at a statement, as one value: where it is set (on every path, on some, or on none) and to what text, with its elements when it is an array whose every element the walk knows; where an export took it by its name (one no export took by name, such as a variable the shell set as it started, is exported only where the **unlisted** fact says every name may be); where it has the integer attribute of `declare -i`; and the variable it names when `declare -n` made it a nameref. A join joins the two values of each variable, and every name the scope holds no fact of is what its **unlisted** fact says: unset, set to a value not known, or exported (ADR 0010).
_Avoid_: Partly set (now set on `some` paths), hidden (what `local` hides is the caller's variable)

**Positional parameters**:
The parameters `$1`, `$2`, … of a call, with `$#`, `$@` and `$*`: the words of a function's call, a nested shell's operands (`bash -c TEXT NAME WORD…`, `bash -s WORD…`), and what `set --` and `shift` leave. A call's frame holds the caller's, which its return gives back. Each value is known or not, and so is their number: the line's own start leaves them unknown (ADR 0009), and so does a `.` or `source` with words after its file (ADR 0012).
_Avoid_: Arguments (a command's words after the program), argv
